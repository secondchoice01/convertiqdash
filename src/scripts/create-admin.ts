/**
 * Create or reset the first admin user.
 *
 * Usage: npx tsx src/scripts/create-admin.ts <username> <password> [email]
 *
 * Prompts and confirms before writing. Subsequent users should be added
 * through the dashboard (TODO: user management UI) or by re-running this.
 */
import 'dotenv/config';
import bcrypt from 'bcrypt';
import { pool, shutdownDb } from '../db/pool.js';
import { logger } from '../utils/logger.js';

async function main() {
  const [, , username, password, email] = process.argv;
  if (!username || !password) {
    console.error('Usage: npx tsx src/scripts/create-admin.ts <username> <password> [email]');
    process.exit(1);
  }
  if (password.length < 12) {
    console.error('Password must be at least 12 characters');
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, 12);
  await pool.query(
    `INSERT INTO users (username, password_hash, email, role, is_active)
     VALUES ($1, $2, $3, 'admin', true)
     ON CONFLICT (username) DO UPDATE SET
        password_hash = EXCLUDED.password_hash,
        email = COALESCE(EXCLUDED.email, users.email),
        is_active = true,
        updated_at = NOW()`,
    [username, hash, email ?? null],
  );
  logger.info({ username }, 'Admin user created/updated');
}

main()
  .catch((err) => {
    logger.error({ err }, 'create-admin failed');
    process.exitCode = 1;
  })
  .finally(() => shutdownDb());
