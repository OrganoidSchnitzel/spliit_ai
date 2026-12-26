'use strict';

const { Pool } = require('pg');
const config = require('./config');

// When DB_SSL=true, enable TLS. Certificate validation stays on by default;
// set DB_SSL_REJECT_UNAUTHORIZED=false only if connecting to a self-signed cert
// and you understand the security implications.
const sslConfig = (() => {
  if (!config.database.ssl) return false;
  const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';
  return { rejectUnauthorized };
})();

const pool = new Pool({
  host: config.database.host,
  port: config.database.port,
  database: config.database.name,
  user: config.database.user,
  password: config.database.password,
  ssl: sslConfig,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  // Without these, a database that vanishes mid-query hangs the run for good.
  query_timeout: 30000,
  keepAlive: true,
});

pool.on('error', (err) => {
  console.error('[DB] Unexpected pool error:', err.message);
});

const debugEnabled = config.logLevel === 'debug';
// Anything above this is worth surfacing even outside debug logging.
const SLOW_QUERY_MS = 1000;

/**
 * When a host name resolves to several addresses, Node reports the failure as
 * an AggregateError whose message is empty. Say what went wrong instead.
 */
async function run(text, params) {
  try {
    return await pool.query(text, params);
  } catch (err) {
    if (!err.message) {
      const reasons = (err.errors || []).map((e) => e.message).join('; ');
      err.message = reasons || err.code || 'Database connection failed';
    }
    throw err;
  }
}

/**
 * Run a query against the Spliit PostgreSQL database.
 * @param {string} text - SQL query
 * @param {Array} [params] - Query parameters
 */
async function query(text, params) {
  const start = Date.now();
  const res = await run(text, params);
  const duration = Date.now() - start;

  if (debugEnabled) {
    console.debug(`[DB] query (${duration}ms): ${text.trim().substring(0, 80)}`);
  } else if (duration >= SLOW_QUERY_MS) {
    console.warn(`[DB] slow query (${duration}ms): ${text.trim().substring(0, 120)}`);
  }
  return res;
}

/**
 * Check that the database is reachable.
 */
async function healthCheck() {
  const res = await run('SELECT 1');
  return res.rowCount === 1;
}

module.exports = { query, healthCheck, pool };
