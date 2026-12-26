'use strict';

jest.mock('pg', () => {
  const pool = { query: jest.fn(), on: jest.fn() };
  return { Pool: jest.fn(() => pool), pool };
});

const { pool } = require('pg');
const db = require('../src/db');

test('a failed connection always says why', async () => {
  const refused = new AggregateError([new Error('refused ::1'), new Error('refused 127.0.0.1')]);
  pool.query.mockRejectedValue(refused);
  await expect(db.query('SELECT 1')).rejects.toThrow('refused ::1; refused 127.0.0.1');
  pool.query.mockRejectedValue(Object.assign(new Error(''), { code: 'ECONNREFUSED' }));
  await expect(db.healthCheck()).rejects.toThrow('ECONNREFUSED');
});
