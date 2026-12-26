'use strict';

/**
 * Whole runs against a stateful stand-in for Spliit's database and an Ollama
 * mocked at the HTTP client. Each case reproduces a failure seen in real use.
 */

const axios = require('axios');
jest.mock('axios');
const mockPost = jest.fn();
axios.create.mockReturnValue({ post: mockPost, get: jest.fn() });
jest.mock('../src/db', () => ({ query: jest.fn(), healthCheck: jest.fn(), pool: {} }));

const CATEGORIES = require('./spliitCategories');
const db = require('../src/db');
const app = require('../src/app');
const localDb = require('../src/localDb');
const settingsStore = require('../src/settingsStore');
const historyService = require('../src/services/historyService');
const wordLists = require('../src/data/germanWordLists');
const { runBatch } = require('../src/services/categorizationService');

let expenses;

db.query.mockImplementation(async (sql, params) => {
  if (sql.includes('FROM "Category"')) return { rows: CATEGORIES };
  if (sql.startsWith('UPDATE')) {
    const found = expenses.find((e) => e.id === params[1] && e.categoryId === 0);
    if (found) [found.categoryId] = params;
    return { rowCount: found ? 1 : 0 };
  }
  return { rows: expenses.filter((e) => e.categoryId === 0).slice(0, params[0]) };
});

const given = (...titles) => {
  expenses = titles.map((title, i) => ({ id: `e${i}`, title, amount: 100, categoryId: 0 }));
};
const categoryOf = (i = 0) => CATEGORIES.find((c) => c.id === expenses[i].categoryId).name;
const reply = (body, extra) => ({ data: { response: JSON.stringify(body), ...extra } });
const modelSays = (categoryName, confidence = 0.9) =>
  mockPost.mockResolvedValue(reply({ reasoning: 'r', categoryName, confidence }));
const httpError = (status, error) =>
  Object.assign(new Error(`status ${status}`), { response: { status, data: { error } } });
const hoursPass = (h) =>
  localDb
    .get()
    .prepare('UPDATE history SET processed_at = datetime(processed_at, ?)')
    .run(`-${h} hours`);

const HARD = 'Zahlung Quibblewick';

beforeAll(() => app.init());
beforeEach(() => {
  mockPost.mockReset();
  settingsStore.resetAll();
  historyService.clear();
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation();
});

test('"General" is not an answer: held for review, not re-sent on every run', async () => {
  given(HARD);
  modelSays('General');
  expect(await runBatch()).toMatchObject({ applied: 0, lowConfidence: 1 });
  await runBatch();
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(mockPost.mock.calls[0][1].prompt).not.toMatch(/0:General|1:Payment/);
});

test('an outage stops the run without using up attempts', async () => {
  given(HARD, `${HARD} 2`);
  mockPost.mockRejectedValue(httpError(404, 'model not found'));
  for (let i = 0; i < 6; i += 1) {
    expect(await runBatch()).toMatchObject({
      processed: 0,
      remaining: 2,
      error: expect.stringContaining('model not found'),
    });
  }
  modelSays('Groceries');
  await runBatch();
  expect(categoryOf()).toBe('Groceries');
});

test('two timeouts in a row end the run', async () => {
  given(...[1, 2, 3, 4].map((n) => `${HARD} ${n}`));
  mockPost.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));
  expect(await runBatch()).toMatchObject({ processed: 2, errors: 2 });
  // The second try of each gets twice the time, for a model still loading.
  const [first, second] = mockPost.mock.calls.map((c) => c[2].timeout);
  expect(second).toBe(first * 2);
}, 10000);

test('a new keyword categorizes expenses that had been given up on', async () => {
  given(HARD);
  modelSays('Groceries', 0.1);
  for (let i = 0; i < 5; i += 1) {
    await runBatch();
    hoursPass(30);
  }
  expect(mockPost).toHaveBeenCalledTimes(4);
  wordLists.addKeyword('groceryStores', 'Quibblewick');
  await runBatch();
  wordLists.resetList('groceryStores');
  expect(categoryOf()).toBe('Groceries');
});

test('changing the model gives waiting expenses a fresh start', async () => {
  given(HARD);
  modelSays('Groceries', 0.1);
  await runBatch();
  modelSays('Groceries');
  await runBatch();
  expect(categoryOf()).toBe('General');
  settingsStore.setMany({ 'ollama.model': 'other' });
  await runBatch();
  expect(categoryOf()).toBe('Groceries');
});

test('stuck expenses do not starve older ones, and word lists ignore the batch size', async () => {
  given(...Array.from({ length: 60 }, (_, i) => `${HARD} ${i}`), 'Rewe');
  modelSays('Groceries', 0.1);
  expect(await runBatch()).toMatchObject({ applied: 1, lowConfidence: 10, remaining: 50 });
  expect(categoryOf(60)).toBe('Groceries');
  for (let i = 0; i < 5; i += 1) await runBatch();
  expect(mockPost).toHaveBeenCalledTimes(60);
});

test('a category chosen in Spliit while the model is thinking is kept', async () => {
  given(HARD);
  mockPost.mockImplementation(async () => {
    expenses[0].categoryId = 13;
    return reply({ reasoning: 'r', categoryName: 'Groceries', confidence: 0.9 });
  });
  await runBatch();
  expect(categoryOf()).toBe('Furniture');
});

test('an expense set back to General in Spliit is left alone until it is renamed', async () => {
  given('Rewe');
  await runBatch();
  expenses[0].categoryId = 0;
  await runBatch();
  expect(categoryOf()).toBe('General');
  expenses[0].title = 'Lidl';
  await runBatch();
  expect(categoryOf()).toBe('Groceries');
});

test('a dry run asks once; switching it off applies', async () => {
  settingsStore.setMany({ dryRun: true });
  given(HARD, 'Rewe');
  modelSays('Groceries');
  await runBatch();
  expect(await runBatch()).toMatchObject({ processed: 0 });
  expect(mockPost).toHaveBeenCalledTimes(1);
  settingsStore.setMany({ dryRun: false });
  await runBatch();
  expect([categoryOf(0), categoryOf(1)]).toEqual(['Groceries', 'Groceries']);
});

test.each([[85], ['85%'], ['0,85']])('understands confidence written as %p', async (confidence) => {
  given(HARD);
  modelSays('groceries', confidence);
  await runBatch();
  expect(categoryOf()).toBe('Groceries');
});

test('recovers from a cut-off answer and from an Ollama without schema support', async () => {
  given(HARD);
  mockPost.mockImplementation(async (_url, payload) => {
    if (typeof payload.format === 'object') throw httpError(400, 'cannot unmarshal .format');
    return payload.options.num_predict > 256
      ? reply({ reasoning: 'r', categoryName: 'Groceries', confidence: 0.9 })
      : { data: { response: '{"reasoning":"too lo', done_reason: 'length' } };
  });
  await runBatch();
  expect(categoryOf()).toBe('Groceries');
  expect(mockPost.mock.calls[0][1].think).toBe(false);
});

test('a title is never interpreted as a replacement pattern or placeholder', async () => {
  given("Cash $& $' {{notes}}");
  modelSays('Groceries');
  await runBatch();
  expect(mockPost.mock.calls[0][1].prompt).toContain("Title:Cash $& $' {{notes}}\n");
});
