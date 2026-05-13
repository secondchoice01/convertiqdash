import { Pool, PoolClient } from 'pg';
import { getConfig } from '../config.js';
import { logger } from '../utils/logger.js';

const cfg = getConfig();

export const pool = new Pool({
  connectionString: cfg.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected PG pool error');
});

export async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function shutdownDb(): Promise<void> {
  await pool.end();
}
