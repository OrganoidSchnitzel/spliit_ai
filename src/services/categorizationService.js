'use strict';

const db = require('../db');
const ollamaService = require('./ollamaService');
const historyService = require('./historyService');
const settingsStore = require('../settingsStore');
const germanWordLists = require('../data/germanWordLists');

/** Spliit's category table is a fixed seed list; re-reading it per request is waste. */
const CATEGORY_CACHE_TTL_MS = 5 * 60 * 1000;
let categoryCache = { rows: null, fetchedAt: 0 };

/** Only one batch may run at a time; the cron tick and the UI button share this. */
let activeRun = null;
let lastRunSummary = null;

/**
 * Fetch all available categories from the Spliit database.
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<Array<{ id: number, grouping: string, name: string }>>}
 */
async function getCategories(opts = {}) {
  const fresh = Date.now() - categoryCache.fetchedAt < CATEGORY_CACHE_TTL_MS;
  if (!opts.force && categoryCache.rows && fresh) return categoryCache.rows;

  const res = await db.query('SELECT id, grouping, name FROM "Category" ORDER BY grouping, name');
  // Never cache an empty list: Spliit may still be running its migrations.
  if (res.rows.length) categoryCache = { rows: res.rows, fetchedAt: Date.now() };
  return res.rows;
}

function invalidateCategoryCache() {
  categoryCache = { rows: null, fetchedAt: 0 };
}

/**
 * Fetch expenses that have not yet been categorized.
 * @param {{ limit?: number }} [opts]
 */
async function getUncategorizedExpenses(opts = {}) {
  const res = await db.query(
    `SELECT e.id, e.title, e.amount, e.notes, e."expenseDate",
            g.currency, g.name AS "groupName"
     FROM "Expense" e
     JOIN "Group" g ON g.id = e."groupId"
     WHERE e."categoryId" = 0
       AND e."isReimbursement" = false
     ORDER BY e."expenseDate" DESC, e.id
     LIMIT $1`,
    [opts.limit || settingsStore.get('processing.batchSize')]
  );
  return res.rows;
}

/** Count of everything still uncategorized, regardless of batch size. */
async function countUncategorized() {
  const res = await db.query(
    `SELECT COUNT(*)::int AS n
     FROM "Expense" e
     WHERE e."categoryId" = 0 AND e."isReimbursement" = false`
  );
  return res.rows[0].n;
}

/**
 * Fetch a single expense by ID including group info.
 * @param {string} expenseId
 */
async function getExpenseById(expenseId) {
  const res = await db.query(
    `SELECT e.id, e.title, e.amount, e.notes, e."expenseDate", e."categoryId",
            g.currency, g.name AS "groupName"
     FROM "Expense" e
     JOIN "Group" g ON g.id = e."groupId"
     WHERE e.id = $1`,
    [expenseId]
  );
  return res.rows[0] || null;
}

/**
 * Update the categoryId of an expense in the Spliit database.
 * @param {string} expenseId
 * @param {number} categoryId
 */
async function updateExpenseCategory(expenseId, categoryId) {
  await db.query('UPDATE "Expense" SET "categoryId" = $1 WHERE id = $2', [categoryId, expenseId]);
}

/**
 * Like updateExpenseCategory, but only if the expense is still uncategorized.
 * The model can take minutes; a category picked in Spliit meanwhile wins.
 * @returns {Promise<boolean>} whether the category was written
 */
async function applyIfStillUncategorized(expenseId, categoryId) {
  const res = await db.query(
    'UPDATE "Expense" SET "categoryId" = $1 WHERE id = $2 AND "categoryId" = 0',
    [categoryId, expenseId]
  );
  return res.rowCount > 0;
}

/**
 * Decide whether an expense is due for another attempt.
 *
 * Without this, an expense that never clears the confidence threshold would be
 * re-sent to the LLM on every run, forever.
 *
 * @param {{ attempts: number, hoursSinceLast: number, dryRun?: boolean } | undefined} state
 * @param {number[]} backoff - escalating wait in hours
 * @returns {{ due: boolean, exhausted: boolean, waitHours?: number }}
 */
function isDue(state, backoff) {
  if (!state) return { due: true, exhausted: false };
  // A dry run already logged its answer; asking again would only repeat it.
  if (state.dryRun) return { due: false, exhausted: false };
  if (state.attempts > backoff.length) return { due: false, exhausted: true };
  const waitHours = backoff[state.attempts - 1];
  if (state.hoursSinceLast >= waitHours) return { due: true, exhausted: false };
  return { due: false, exhausted: false, waitHours };
}

/**
 * Process a single expense: ask for a suggestion and apply it if it clears the
 * confidence threshold.
 *
 * @param {object} expense
 * @param {Array} categories
 * @param {{ dryRun?: boolean }} [opts]
 */
async function processExpense(expense, categories, opts = {}) {
  const threshold = settingsStore.get('confidenceThreshold');
  const dryRun = opts.dryRun ?? settingsStore.get('dryRun');
  const autoApplyWordList = settingsStore.get('autoApplyWordListMatches');

  const base = {
    expenseId: expense.id,
    title: expense.title,
    groupName: expense.groupName,
    amount: expense.amount,
    currency: expense.currency,
  };

  try {
    const suggestion = await ollamaService.suggestCategory(expense, categories);
    const categoryEntry = categories.find((c) => c.id === suggestion.categoryId);
    const categoryName = categoryEntry ? categoryEntry.name : suggestion.categoryName;

    const record = {
      ...base,
      categoryId: suggestion.categoryId,
      categoryName,
      confidence: suggestion.confidence,
      reasoning: suggestion.reasoning,
      source: suggestion.source,
      durationMs: suggestion.durationMs,
    };

    const meetsThreshold = suggestion.confidence >= threshold;
    const wordListBlocked = suggestion.source === 'wordlist' && !autoApplyWordList;

    if (!meetsThreshold || wordListBlocked) {
      const why = wordListBlocked
        ? 'word-list auto-apply is off'
        : `${suggestion.confidence.toFixed(2)} < ${threshold}`;
      console.log(`[Categorization] Holding "${expense.title}" for review: ${why}`);
      historyService.recordResult({ ...record, status: historyService.STATUS.LOW_CONFIDENCE });
      return { expenseId: expense.id, status: 'low_confidence', suggestion };
    }

    if (dryRun) {
      console.log(
        `[Categorization] DRY RUN — would set category ${suggestion.categoryId} on "${expense.title}"`
      );
      historyService.recordResult({ ...record, status: historyService.STATUS.DRY_RUN });
      return { expenseId: expense.id, status: 'dry_run', suggestion };
    }

    if (!(await applyIfStillUncategorized(expense.id, suggestion.categoryId))) {
      console.log(`[Categorization] "${expense.title}" was categorized in Spliit meanwhile.`);
      return { expenseId: expense.id, status: 'superseded', suggestion };
    }
    console.log(
      `[Categorization] Applied ${suggestion.categoryId} to "${expense.title}" ` +
        `(confidence=${suggestion.confidence.toFixed(2)}, via ${suggestion.source})`
    );
    historyService.recordResult({ ...record, status: historyService.STATUS.APPLIED });
    return { expenseId: expense.id, status: 'applied', suggestion };
  } catch (err) {
    // An outage says nothing about this expense, so it must not use up one of
    // its attempts. The batch stops and tries again on the next run.
    if (err.kind === 'outage') throw err;
    console.error(`[Categorization] Error processing "${expense.title}": ${err.message}`);
    historyService.recordResult({
      ...base,
      status: historyService.STATUS.ERROR,
      reasoning: err.message,
    });
    return { expenseId: expense.id, status: 'error', error: err.message, errorKind: err.kind };
  }
}

/**
 * Record a category the user chose by hand.
 *
 * A manual correction is the strongest accuracy signal this app gets — the
 * user stating the right answer for a title the model got wrong — so it is
 * written to the history log rather than only to Spliit.
 *
 * @param {object} expense
 * @param {{ id: number, name: string }} category
 * @param {{ note?: string }} [opts]
 */
async function applyManualCategory(expense, category, opts = {}) {
  await updateExpenseCategory(expense.id, category.id);
  historyService.recordResult({
    expenseId: expense.id,
    title: expense.title,
    groupName: expense.groupName,
    amount: expense.amount,
    currency: expense.currency,
    categoryId: category.id,
    categoryName: category.name,
    confidence: 1,
    reasoning: opts.note || 'Set manually from the UI.',
    status: historyService.STATUS.MANUAL,
    source: 'manual',
  });
  // A corrected expense should not stay parked.
  historyService.unparkExpense(expense.id);
  return { expenseId: expense.id, categoryId: category.id, categoryName: category.name };
}

/** Enough for any real backlog, while keeping one run's memory bounded. */
const MAX_CANDIDATES = 5000;

/**
 * Split the uncategorized expenses into what the word lists can answer right
 * now and what needs the model, in the order the model should see it.
 */
function planRun(expenses, categories, { force, dryRun }) {
  const backoff = settingsStore.get('processing.retryBackoffHours');
  const parked = new Set(historyService.getParkedExpenseIds());
  const settled = historyService.getSettledKeys();
  const attempts = historyService.getAttemptState();
  const useWordLists =
    settingsStore.get('wordListsEnabled') && settingsStore.get('autoApplyWordListMatches');
  const threshold = settingsStore.get('confidenceThreshold');

  const byWordList = [];
  const fresh = [];
  const retries = [];
  const later = [];
  let waiting = 0;
  let exhausted = 0;

  for (const expense of expenses) {
    const key = historyService.stateKey(expense.id, expense.title);
    if (parked.has(expense.id) || settled.has(key)) continue;

    const state = attempts.get(key);
    const verdict = isDue(state, backoff);

    // Word lists are free, so they skip the backoff and the batch size: a
    // newly added keyword takes effect on everything it matches.
    if (useWordLists && !(dryRun && state && state.dryRun)) {
      const match = germanWordLists.matchWordList(expense, categories);
      if (match && match.confidence >= threshold) {
        byWordList.push(expense);
        continue;
      }
    }

    if (verdict.due) (state ? retries : fresh).push({ expense, state });
    else if (force) later.push({ expense, state });
    else if (verdict.exhausted) exhausted += 1;
    else waiting += 1;
  }

  // Never-attempted first, so stuck expenses cannot starve the rest; then
  // whatever has waited longest.
  const longestWait = (a, b) => b.state.hoursSinceLast - a.state.hoursSinceLast;
  const forModel = [...fresh, ...retries.sort(longestWait), ...later.sort(longestWait)].map(
    (item) => item.expense
  );
  return { byWordList, forModel, waiting, exhausted };
}

async function executeBatch(opts) {
  const startedAt = Date.now();
  console.log('[Categorization] Starting batch run...');

  const stats = {
    processed: 0,
    applied: 0,
    lowConfidence: 0,
    errors: 0,
    dryRun: 0,
    skipped: 0,
    parked: 0,
    remaining: 0,
    error: null,
  };

  const [categories, expenses] = await Promise.all([
    getCategories(),
    getUncategorizedExpenses({ limit: MAX_CANDIDATES }),
  ]);
  if (categories.length === 0) {
    console.warn('[Categorization] No categories found in database. Aborting.');
    return { ...stats, error: 'No categories found in the Spliit database.' };
  }

  const dryRun = opts.dryRun ?? settingsStore.get('dryRun');
  const plan = planRun(expenses, categories, { force: opts.force === true, dryRun });
  const forModel = plan.forModel.slice(0, settingsStore.get('processing.batchSize'));
  stats.skipped = plan.waiting;
  stats.parked = plan.exhausted;
  stats.remaining = plan.forModel.length - forModel.length;

  console.log(
    `[Categorization] ${expenses.length} uncategorized: ${plan.byWordList.length} by word list, ` +
      `${forModel.length} for the model (${stats.remaining} more queued), ` +
      `${plan.waiting} waiting for a retry, ${plan.exhausted} need a manual category.`
  );

  const queue = [...plan.byWordList, ...forModel];
  let handled = 0;
  let slowInARow = 0;
  for (const expense of queue) {
    let result;
    try {
      result = await processExpense(expense, categories, opts);
    } catch (err) {
      stats.error = err.message;
      console.error(`[Categorization] Stopping this run: ${err.message}`);
      break;
    }
    handled += 1;
    if (result.status === 'superseded') continue;

    stats.processed += 1;
    if (result.status === 'applied') stats.applied += 1;
    else if (result.status === 'low_confidence') stats.lowConfidence += 1;
    else if (result.status === 'dry_run') stats.dryRun += 1;
    else stats.errors += 1;

    // One slow expense is bad luck; two in a row mean Ollama cannot keep up,
    // and the rest of the batch would only burn time and attempts.
    slowInARow = ['timeout', 'server'].includes(result.errorKind) ? slowInARow + 1 : 0;
    if (slowInARow >= 2) {
      stats.error = result.error;
      console.error(`[Categorization] Stopping this run: ${result.error}`);
      break;
    }
  }

  // Whatever an early stop left behind is still queued.
  stats.remaining += queue.length - handled;
  stats.durationMs = Date.now() - startedAt;
  console.log(
    `[Categorization] Batch done in ${stats.durationMs}ms. ` +
      `processed=${stats.processed} applied=${stats.applied} ` +
      `low_confidence=${stats.lowConfidence} errors=${stats.errors}`
  );
  return stats;
}

/**
 * Run automatic categorization over the due uncategorized expenses.
 *
 * @param {{ force?: boolean, dryRun?: boolean }} [opts] - `force` also retries
 *   expenses that are waiting out the backoff or have used up their attempts
 */
async function runBatch(opts = {}) {
  if (activeRun) {
    console.log('[Categorization] A batch is already running; skipping this trigger.');
    return { alreadyRunning: true, lastRun: lastRunSummary };
  }

  activeRun = executeBatch(opts);
  try {
    const stats = await activeRun;
    lastRunSummary = { ...stats, finishedAt: new Date().toISOString() };
    return stats;
  } catch (err) {
    lastRunSummary = { error: err.message, finishedAt: new Date().toISOString() };
    throw err;
  } finally {
    activeRun = null;
    try {
      historyService.prune();
    } catch (err) {
      console.warn(`[Categorization] History prune failed: ${err.message}`);
    }
  }
}

// An attempt only counts against the setup it was made with: a different
// model, prompt or threshold deserves a fresh look at everything.
const RETRY_RELEVANT = /^(ollama\.|confidenceThreshold$|dryRun$|wordListsEnabled$|autoApply)/;
settingsStore.onChange((changed) => {
  if (changed.some((key) => RETRY_RELEVANT.test(key))) historyService.resetAttempts();
});

function isRunning() {
  return activeRun !== null;
}

function getLastRunSummary() {
  return lastRunSummary;
}

module.exports = {
  getCategories,
  invalidateCategoryCache,
  getUncategorizedExpenses,
  countUncategorized,
  getExpenseById,
  updateExpenseCategory,
  applyManualCategory,
  processExpense,
  runBatch,
  isDue,
  isRunning,
  getLastRunSummary,
};
