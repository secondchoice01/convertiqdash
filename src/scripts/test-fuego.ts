/**
 * Test script for the Fuego adapter.
 *
 * Usage: npm run test:fuego -- [active|paused|read]
 *   active = toggle Dozer Health - Shared Health Leads to active
 *   paused = toggle it to paused
 *   read   = print current state of all sources visible in the portal
 *
 * This script runs OUTSIDE the main sync engine, so it does not require the
 * database. It only requires the FUEGO_* env vars in .env.
 */
import 'dotenv/config';
import { chromium } from 'playwright';
import { FuegoAdapter } from '../integrations/vendors/fuego.js';

const TARGET_SOURCE = 'Dozer Health - Shared Health Leads';

async function main() {
  const arg = process.argv[2] || 'read';
  if (!['active', 'paused', 'read'].includes(arg)) {
    console.error('Usage: npm run test:fuego -- [active|paused|read]');
    process.exit(1);
  }

  const headless = (process.env.PLAYWRIGHT_HEADLESS ?? 'true').toLowerCase() !== 'false';
  console.log(`[test-fuego] launching browser (headless=${headless})`);
  const browser = await chromium.launch({ headless, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const adapter = new FuegoAdapter();
  try {
    console.log('[test-fuego] ensuring session');
    const ctx = await adapter.ensureSession(browser);

    if (arg === 'read') {
      console.log('[test-fuego] reading source states');
      const states = await adapter.readAllSourceStates(ctx);
      console.table(states);
    } else {
      console.log(`[test-fuego] setting "${TARGET_SOURCE}" to ${arg}`);
      const result = await adapter.setSourceState(ctx, TARGET_SOURCE, arg as 'active' | 'paused');
      console.log('[test-fuego] result:', result);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('[test-fuego] error:', err);
  process.exit(1);
});
