'use strict';

const axios = require('axios');
const config = require('../config');
const settingsStore = require('../settingsStore');
const germanWordLists = require('../data/germanWordLists');

/**
 * Response contract, passed to Ollama as `format` so decoding is constrained
 * to this shape. Category names are an enum, so the model cannot invent one,
 * and `reasoning` comes first because fields are generated in this order: with
 * the category first, the model commits before it has considered anything.
 */
function buildResponseSchema(categories) {
  return {
    type: 'object',
    required: ['reasoning', 'categoryName', 'confidence'],
    properties: {
      reasoning: { type: 'string' },
      categoryName: { type: 'string', enum: [...new Set(categories.map((c) => c.name))] },
      confidence: { type: 'number' },
    },
  };
}

/**
 * Spliit's "Uncategorized" group (General = 0, Payment = 1) is not an answer.
 * General in particular *is* the uncategorized marker: accepting it looked
 * like success while the expense stayed uncategorized and came back every run.
 */
function selectableCategories(categories) {
  return categories.filter(
    (c) => c.id !== 0 && String(c.grouping).toLowerCase() !== 'uncategorized'
  );
}

const MAX_FURNITURE_NON_HOME_CONFIDENCE = 0.39;
const HEALTH_TIMEOUT_MS = 4000;

/** Connection-level failures: the server was not reachable. */
const CONNECTION_CODES = ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH'];

let client = null;
let clientKey = null;

/**
 * Axios client, rebuilt when the base URL or timeout changes at runtime.
 */
function getClient() {
  const baseURL = settingsStore.get('ollama.baseUrl');
  const timeout = settingsStore.get('ollama.timeoutMs');
  const key = `${baseURL}|${timeout}`;
  if (!client || clientKey !== key) {
    client = axios.create({ baseURL, timeout });
    clientKey = key;
  }
  return client;
}

// Invalidate the cached client whenever connection settings change.
settingsStore.onChange((changed) => {
  if (changed.some((k) => k === 'ollama.baseUrl' || k === 'ollama.timeoutMs')) {
    client = null;
  }
});

/** Ollama treats a name without a tag as ":latest"; any other tag must match. */
function sameModel(a, b) {
  const full = (name) => (name.includes(':') ? name : `${name}:latest`).toLowerCase();
  return full(a) === full(b);
}

/**
 * Check that Ollama is reachable and report which models it has.
 * @returns {Promise<{ ok: boolean, models: string[], modelAvailable?: boolean }>}
 */
async function healthCheck() {
  try {
    const res = await getClient().get('/api/tags', { timeout: HEALTH_TIMEOUT_MS });
    const models = (res.data.models || []).map((m) => m.name);
    const configured = settingsStore.get('ollama.model');
    return {
      ok: true,
      models,
      model: configured,
      // A configured model that is not pulled is the single most common
      // cause of "every expense errors", and it was invisible before.
      modelAvailable: models.some((m) => sameModel(m, configured)),
    };
  } catch (err) {
    return { ok: false, models: [], error: err.message };
  }
}

/**
 * Build the prompt that asks the model to categorize an expense.
 * @param {{ title: string, amount: number, notes?: string, currency?: string }} expense
 * @param {Array<{ id: number, grouping: string, name: string }>} categories
 * @returns {string}
 */
function buildPrompt(expense, categories) {
  const custom = settingsStore.get('ollama.customPromptTemplate');
  if (custom) return buildCustomPrompt(expense, categories, custom);
  return buildCustomPrompt(expense, categories, getDefaultPromptTemplate()).replace(
    /^Notes:[ \t]*\n/m,
    ''
  );
}

function formatAmount(expense) {
  const value = (Number(expense.amount || 0) / 100).toFixed(2);
  return expense.currency ? `${value}${expense.currency}` : value;
}

/**
 * Placeholders a custom template may use.
 */
const TEMPLATE_PLACEHOLDERS = ['title', 'amount', 'notes', 'categories', 'categoryList'];

/** Placeholders a template must contain to be usable at all. */
const REQUIRED_PLACEHOLDERS = ['title', 'categories'];

/**
 * Validate a custom prompt template. A template missing its placeholders used
 * to be accepted and then silently broke every subsequent categorization.
 * @param {string} template
 * @returns {{ ok: true } }
 */
function validatePromptTemplate(template) {
  if (typeof template !== 'string' || !template.trim()) {
    throw Object.assign(new Error('Template cannot be empty'), { statusCode: 400 });
  }

  const missing = REQUIRED_PLACEHOLDERS.filter(
    (name) => !new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(template)
  );
  if (missing.length) {
    throw Object.assign(
      new Error(
        `Template is missing required placeholder(s): ${missing.map((m) => `{{${m}}}`).join(', ')}`
      ),
      { statusCode: 400 }
    );
  }

  const unknown = [...template.matchAll(/\{\{\s*(\w+)\s*\}\}/g)]
    .map((m) => m[1])
    .filter((name) => !TEMPLATE_PLACEHOLDERS.includes(name));
  if (unknown.length) {
    throw Object.assign(
      new Error(
        `Template uses unknown placeholder(s): ${[...new Set(unknown)]
          .map((m) => `{{${m}}}`)
          .join(', ')}. Available: ${TEMPLATE_PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ')}`
      ),
      { statusCode: 400 }
    );
  }

  return { ok: true };
}

/**
 * Render a custom template.
 * Placeholders: {{title}}, {{amount}}, {{notes}}, {{categories}}, {{categoryList}}
 */
function buildCustomPrompt(expense, categories, template) {
  const selectable = selectableCategories(categories);
  const values = {
    title: expense.title,
    amount: formatAmount(expense),
    notes: (expense.notes || '').trim(),
    categories: selectable.map((c) => `${c.id}:${c.name}`).join('|'),
    categoryList: selectable.map((c) => `[${c.id}] ${c.name} (${c.grouping})`).join('\n'),
  };

  // One pass with a function: a replacement *string* would interpret "$&" or
  // "$'" in a title, and sequential passes would expand "{{notes}}" inside one.
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, name) =>
    name in values ? String(values[name]) : whole
  );
}

/** The prompt used when no custom template is set. */
function getDefaultPromptTemplate() {
  return `Categorize expense. Return JSON only.
Title:{{title}}
Amount:{{amount}}
Notes:{{notes}}
Categories(id:name): {{categories}}

Rules:
- Pick ONE category from the list
- German context examples:
  * Lidl/Rewe/Edeka/Aldi→Groceries
  * Tankstelle/Shell/Aral→Gas/Fuel
  * IKEA/Möbel→Furniture
  * Apotheke/Arzt→Medical Expenses
  * Deutsche Bahn/Bus→Bus/Train
- Match by merchant type, not just word similarity
- If nothing fits or you are guessing, use a confidence below 0.3
- Output format:
{"reasoning":"<max 12 words>","categoryName":"<exact name>","confidence":<0-1>}`;
}

// ─── Response parsing ──────────────────────────────────────────────────────────
// Structured output makes most of this unnecessary on the happy path, but it
// stays as a fallback for older Ollama builds and for models that ignore the
// schema.

/** Strip markdown code fences some models wrap around JSON output. */
function stripMarkdown(text) {
  return text.replace(/```(?:json)?/gi, '').trim();
}

/** Remove reasoning/thinking wrapper tags emitted by some models. */
function stripThinkingTags(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

/**
 * Extract the first complete top-level JSON object from noisy model output,
 * ignoring braces inside strings.
 */
function extractFirstJsonObject(text) {
  const cleaned = stripThinkingTags(stripMarkdown(text || ''));
  const firstBraceIndex = cleaned.search(/\{/);
  if (firstBraceIndex < 0) return cleaned;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = firstBraceIndex; i < cleaned.length; i += 1) {
    const ch = cleaned[i];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return cleaned.slice(firstBraceIndex, i + 1).trim();
    }
  }

  return cleaned.slice(firstBraceIndex).trim();
}

/** Normalize the various shapes Ollama can return into a string. */
function getRawModelText(data) {
  if (!data) return '';
  const candidate =
    data.response !== undefined
      ? data.response
      : data.message && data.message.content !== undefined
        ? data.message.content
        : '';
  if (typeof candidate === 'string') return candidate;
  try {
    return JSON.stringify(candidate);
  } catch {
    return String(candidate || '');
  }
}

function parseModelPayload(raw) {
  const normalizedRaw = stripThinkingTags(stripMarkdown(raw || ''));
  const cleaned = extractFirstJsonObject(normalizedRaw);

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    try {
      parsed = JSON.parse(normalizedRaw);
    } catch {
      throw new Error(`Failed to parse Ollama response as JSON: ${cleaned.substring(0, 200)}`);
    }
  }

  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw new Error(`Failed to parse nested Ollama JSON response: ${parsed.substring(0, 200)}`);
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Ollama response was not a JSON object');
  }

  if (parsed.confidence === undefined) {
    throw new Error('Invalid response shape from Ollama. Missing key(s): confidence');
  }
  if (parsed.categoryName === undefined && parsed.categoryId === undefined) {
    throw new Error('Invalid response shape from Ollama. Missing key(s): categoryName');
  }

  return parsed;
}

// ─── Heuristic guards ──────────────────────────────────────────────────────────

/** Check whether a normalized title contains a keyword as a standalone token. */
function hasTitleKeyword(normalizedTitle, keyword) {
  return (
    normalizedTitle === keyword ||
    normalizedTitle.startsWith(`${keyword} `) ||
    normalizedTitle.endsWith(` ${keyword}`) ||
    normalizedTitle.includes(` ${keyword} `)
  );
}

/** Check whether a category appears furniture/home related. */
function isFurnitureLikeCategory(category) {
  const text = `${category && category.grouping ? category.grouping : ''} ${
    category && category.name ? category.name : ''
  }`.toLowerCase();
  return /möbel|moebel|furniture|home|household|living|interior|wohnung|wohnen/.test(text);
}

/**
 * Down-rank an overconfident non-home classification for a title that is
 * plainly a furniture or household item. It never
 * remaps, it only refuses to auto-apply.
 */
function applyTitleSemanticGuard(expense, suggestion, categories) {
  const normalizedTitle = germanWordLists.normalizeText(expense && expense.title);
  if (!normalizedTitle) return suggestion;

  const furnitureKeywords = germanWordLists.getWordLists().furniture;
  const isFurnitureLikeTitle =
    !!furnitureKeywords &&
    furnitureKeywords.keywords.some((keyword) =>
      hasTitleKeyword(normalizedTitle, germanWordLists.normalizeKeyword(keyword))
    );
  if (!isFurnitureLikeTitle) return suggestion;

  const selectedCategory = categories.find((c) => c.id === suggestion.categoryId);
  const isHomeLikeCategory =
    isFurnitureLikeCategory(selectedCategory || { grouping: '', name: suggestion.categoryName }) ||
    /renovat|diy|hardware|bau|garden/.test(
      `${selectedCategory ? selectedCategory.grouping : ''} ${
        selectedCategory ? selectedCategory.name : suggestion.categoryName
      }`.toLowerCase()
    );
  if (isHomeLikeCategory) return suggestion;

  const guardedConfidence = Math.min(suggestion.confidence, MAX_FURNITURE_NON_HOME_CONFIDENCE);
  if (guardedConfidence === suggestion.confidence) return suggestion;

  return {
    ...suggestion,
    confidence: guardedConfidence,
    reasoning:
      `${suggestion.reasoning} Heuristic note: "${expense.title}" is typically a ` +
      'furniture/household item, so non-home categories were down-ranked.',
  };
}

// ─── Inference ─────────────────────────────────────────────────────────────────

/** An Ollama failure, classified so the batch can tell an outage from a bad answer. */
class OllamaError extends Error {
  /**
   * @param {string} message
   * @param {'outage'|'timeout'|'server'|'request'} kind
   */
  constructor(message, kind) {
    super(message);
    this.kind = kind;
  }
}

function classify(err) {
  const status = err.response && err.response.status;
  if (status) {
    // 404 is "model not pulled"; like a refused connection it affects every
    // expense equally and says nothing about this one.
    if ([401, 403, 404, 502, 503, 504].includes(status)) return 'outage';
    return status >= 500 ? 'server' : 'request';
  }
  if (CONNECTION_CODES.includes(err.code)) return 'outage';
  if (['ECONNABORTED', 'ETIMEDOUT'].includes(err.code) || /timeout/i.test(err.message || '')) {
    return 'timeout';
  }
  return 'outage';
}

function errorDetail(err) {
  return (err.response && err.response.data && err.response.data.error) || err.message;
}

const sleep = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // The HTTP server keeps the loop alive anyway; not holding it open here
    // lets short-lived processes (and the test runner) exit cleanly.
    if (typeof timer.unref === 'function') timer.unref();
  });

/**
 * POST to Ollama, retrying transient failures with backoff.
 *
 * A timeout is retried once with twice the time: the usual cause on slow
 * hardware is the model still being loaded, and repeating the same limit just
 * fails the same way again.
 */
async function generate(payload) {
  const maxRetries = config.ollama.maxRetries;
  const timeout = settingsStore.get('ollama.timeoutMs');
  let lastErr;
  let kind;
  let timedOut = false;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await getClient().post('/api/generate', payload, {
        timeout: timedOut ? timeout * 2 : timeout,
      });
    } catch (err) {
      lastErr = err;
      kind = classify(err);
      const status = err.response && err.response.status;
      const pointless = kind === 'request' || [401, 403, 404].includes(status);
      if (attempt === maxRetries || pointless || (kind === 'timeout' && timedOut)) break;
      if (kind === 'timeout') timedOut = true;
      const waitMs = 500 * 2 ** attempt;
      console.warn(
        `[Ollama] ${errorDetail(err)} — retrying in ${waitMs}ms (attempt ${attempt + 2}/${maxRetries + 1})`
      );
      await sleep(waitMs);
    }
  }

  throw new OllamaError(`Ollama request failed: ${errorDetail(lastErr)}`, kind);
}

/**
 * Ask the model, working around two things that otherwise fail every request:
 * an Ollama too old for schemas, and an answer cut off by the token limit.
 */
async function askModel(prompt, selectable) {
  const numPredict = settingsStore.get('ollama.numPredict');
  const payload = {
    model: settingsStore.get('ollama.model'),
    prompt,
    stream: false,
    // "Thinking" models (qwen3, deepseek-r1, …) otherwise spend the whole token
    // budget thinking and return an empty answer.
    think: false,
    format: settingsStore.get('ollama.useStructuredOutput')
      ? buildResponseSchema(selectable)
      : 'json',
    keep_alive: settingsStore.get('ollama.keepAlive'),
    options: {
      temperature: settingsStore.get('ollama.temperature'),
      num_predict: numPredict,
      num_ctx: settingsStore.get('ollama.numCtx'),
    },
  };

  let response;
  try {
    response = await generate(payload);
  } catch (err) {
    if (err.kind === 'request' && /think/i.test(err.message)) {
      delete payload.think;
      return parseModelPayload(getRawModelText((await generate(payload)).data));
    }
    if (
      typeof payload.format !== 'object' ||
      err.kind !== 'request' ||
      !/format/i.test(err.message)
    ) {
      throw err;
    }
    console.warn('[Ollama] This version does not accept a response schema; using JSON mode.');
    payload.format = 'json';
    response = await generate(payload);
  }

  try {
    return parseModelPayload(getRawModelText(response.data));
  } catch (err) {
    if (!response.data || response.data.done_reason !== 'length') throw err;
    payload.options = { ...payload.options, num_predict: numPredict * 4 };
    response = await generate(payload);
    try {
      return parseModelPayload(getRawModelText(response.data));
    } catch {
      throw new Error(
        `The answer was cut off after ${numPredict * 4} tokens. Raise "Max tokens" in the settings.`
      );
    }
  }
}

/** Accept 0.85, "0.85", 85 and "85%": small models use all of them. */
function parseConfidence(raw) {
  let value = parseFloat(String(raw).replace(',', '.'));
  const percent = /%/.test(String(raw)) || (value >= 2 && value <= 100);
  if (percent) value /= 100;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Invalid confidence in Ollama response: ${raw}`);
  }
  return value;
}

function resolveModelCategory(parsed, categories) {
  const name = String(parsed.categoryName ?? '')
    .trim()
    .toLowerCase();
  const id = parseInt(parsed.categoryId, 10);
  const found =
    (name && categories.find((c) => c.name.toLowerCase() === name)) ||
    categories.find((c) => c.id === id);
  if (!found) {
    throw new Error(
      `Ollama returned invalid category reference: id=${parsed.categoryId}, name="${parsed.categoryName}"`
    );
  }
  return found;
}

/**
 * Suggest a category for an expense.
 *
 * Deterministic word lists are consulted first because they are effectively
 * free; the LLM is the fallback.
 *
 * @param {{ id?: string, title: string, amount: number, notes?: string, currency?: string }} expense
 * @param {Array<{ id: number, grouping: string, name: string }>} categories
 * @param {{ skipWordLists?: boolean }} [opts]
 */
async function suggestCategory(expense, categories, opts = {}) {
  const startedAt = Date.now();

  if (!opts.skipWordLists && settingsStore.get('wordListsEnabled')) {
    const wordListMatch = germanWordLists.matchWordList(expense, categories);
    if (wordListMatch) {
      return { ...wordListMatch, durationMs: Date.now() - startedAt };
    }
  }

  const selectable = selectableCategories(categories);
  const parsed = await askModel(buildPrompt(expense, categories), selectable);
  const category = resolveModelCategory(parsed, categories);
  const noFit = !selectable.includes(category);

  const baseSuggestion = {
    categoryId: category.id,
    categoryName: category.name,
    confidence: noFit ? 0 : parseConfidence(parsed.confidence),
    reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : '',
    source: 'llm',
  };

  // Word lists that are switched off, or skipped in the playground, must not
  // steer the result through the back door.
  const guarded =
    opts.skipWordLists || !settingsStore.get('wordListsEnabled')
      ? baseSuggestion
      : applyTitleSemanticGuard(expense, baseSuggestion, categories);

  return { ...guarded, durationMs: Date.now() - startedAt };
}

module.exports = {
  healthCheck,
  suggestCategory,
  buildPrompt,
  buildCustomPrompt,
  getDefaultPromptTemplate,
  validatePromptTemplate,
  stripMarkdown,
  stripThinkingTags,
  extractFirstJsonObject,
  getRawModelText,
  parseModelPayload,
  isFurnitureLikeCategory,
  applyTitleSemanticGuard,
  hasTitleKeyword,
  buildResponseSchema,
  selectableCategories,
  sameModel,
  OllamaError,
  TEMPLATE_PLACEHOLDERS,
};
