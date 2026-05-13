import { Browser, chromium } from 'playwright';
import { pool } from '../db/pool.js';
import { audit } from '../db/audit.js';
import { childLogger } from '../utils/logger.js';
import { getConfig } from '../config.js';
import { getAdapter } from '../integrations/vendors/registry.js';
import { DemandEvaluation, getRuntimeSettings } from './demand-engine.js';
import { sendAlert } from '../utils/notifications.js';

const log = childLogger({ module: 'sync-executor' });
const cfg = getConfig();

let browser: Browser | null = null;
let executing = false;

async function getBrowser(): Promise<Browser> {
  if (browser && browser.isConnected()) return browser;
  browser = await chromium.launch({
    headless: cfg.PLAYWRIGHT_HEADLESS,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  return browser;
}

export async function shutdownBrowser(): Promise<void> {
  if (browser) {
    await browser.close().catch(() => {});
    browser = null;
  }
}

/**
 * Apply a single evaluation. Handles retries with backoff, audit logging,
 * and updating sync state in DB. Honors dry-run.
 */
export async function applyEvaluation(ev: DemandEvaluation): Promise<void> {
  if (!ev.changed) return;

  const settings = await getRuntimeSettings();
  const adapter = getAdapter(ev.vendor_code);
  if (!adapter) {
    log.error({ vendor_code: ev.vendor_code }, 'No adapter found for vendor');
    await audit({
      category: 'sync',
      level: 'error',
      vendor_source_id: ev.vendor_source_id,
      action: 'apply',
      result: 'failure',
      message: `No adapter registered for vendor "${ev.vendor_code}"`,
      context: { evaluation: ev },
    });
    return;
  }

  // Check vendor not in error state
  const { rows } = await pool.query<{ in_error_state: boolean; vendor_id: number }>(
    `SELECT v.id AS vendor_id, v.in_error_state
       FROM vendor_sources vs JOIN vendors v ON v.id = vs.vendor_id
      WHERE vs.id = $1`,
    [ev.vendor_source_id],
  );
  if (rows[0]?.in_error_state) {
    log.warn({ vendor_code: ev.vendor_code }, 'Skipping - vendor in error state');
    return;
  }
  const vendorId = rows[0]?.vendor_id;

  if (settings.dryRun) {
    log.info(
      {
        vendor: ev.vendor_code,
        source: ev.portal_source_name,
        from: ev.current_desired,
        to: ev.computed_desired,
        reason: ev.reason,
      },
      'DRY RUN - would toggle vendor source',
    );
    await audit({
      category: 'sync',
      vendor_id: vendorId,
      vendor_source_id: ev.vendor_source_id,
      action: ev.computed_desired === 'active' ? 'toggle_on' : 'toggle_off',
      result: 'dry_run',
      message: `Dry run: ${ev.current_desired} -> ${ev.computed_desired}`,
      context: {
        reason: ev.reason,
        active_funded_buyers: ev.active_funded_buyers.length,
        blocked_buyers: ev.blocked_buyers.length,
      },
      dry_run: true,
    });
    // Still update desired_state so dashboard reflects intent
    await pool.query(`UPDATE vendor_sources SET desired_state = $1 WHERE id = $2`, [
      ev.computed_desired,
      ev.vendor_source_id,
    ]);
    return;
  }

  // Real execution with retries
  const maxRetries = cfg.VENDOR_ACTION_MAX_RETRIES;
  const backoffBase = cfg.VENDOR_ACTION_RETRY_BACKOFF_SECONDS;
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const br = await getBrowser();
      const ctx = await adapter.ensureSession(br);
      const result = await adapter.setSourceState(
        ctx,
        ev.portal_source_name,
        ev.computed_desired,
      );
      if (result.success) {
        await pool.query(
          `UPDATE vendor_sources
              SET desired_state = $1,
                  actual_state = $2,
                  last_sync_at = NOW(),
                  last_sync_success = true,
                  consecutive_failures = 0
            WHERE id = $3`,
          [ev.computed_desired, result.newState ?? ev.computed_desired, ev.vendor_source_id],
        );
        await audit({
          category: 'vendor_action',
          vendor_id: vendorId,
          vendor_source_id: ev.vendor_source_id,
          action: ev.computed_desired === 'active' ? 'toggle_on' : 'toggle_off',
          result: 'success',
          message: result.message,
          context: {
            reason: ev.reason,
            attempt,
            active_funded_buyers: ev.active_funded_buyers.length,
          },
        });
        log.info(
          {
            vendor: ev.vendor_code,
            source: ev.portal_source_name,
            to: ev.computed_desired,
            attempt,
          },
          'Sync action succeeded',
        );
        return;
      }
      lastError = result.message;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
      log.warn(
        { attempt, vendor: ev.vendor_code, source: ev.portal_source_name, err: lastError },
        'Sync attempt failed',
      );
    }

    if (attempt < maxRetries) {
      const delaySec = backoffBase * attempt;
      await new Promise((r) => setTimeout(r, delaySec * 1000));
    }
  }

  // All retries exhausted
  await pool.query(
    `UPDATE vendor_sources
        SET last_sync_at = NOW(),
            last_sync_success = false,
            consecutive_failures = consecutive_failures + 1
      WHERE id = $1`,
    [ev.vendor_source_id],
  );
  await pool.query(
    `UPDATE vendors
        SET in_error_state = true,
            last_error = $1,
            last_error_at = NOW()
      WHERE id = $2`,
    [lastError, vendorId],
  );
  await audit({
    category: 'vendor_action',
    level: 'error',
    vendor_id: vendorId,
    vendor_source_id: ev.vendor_source_id,
    action: ev.computed_desired === 'active' ? 'toggle_on' : 'toggle_off',
    result: 'failure',
    message: `Failed after ${maxRetries} attempts: ${lastError}`,
    context: { reason: ev.reason },
  });
  log.error(
    { vendor: ev.vendor_code, source: ev.portal_source_name, err: lastError },
    'Sync action failed after all retries',
  );
  await sendAlert({
    subject: `[ConvertIQ Sync] Vendor action FAILED: ${ev.vendor_code} / ${ev.portal_source_name}`,
    body:
      `Failed to set ${ev.portal_source_name} to ${ev.computed_desired} after ${maxRetries} attempts.\n\n` +
      `Last error: ${lastError}\n\n` +
      `Vendor "${ev.vendor_code}" has been marked in_error_state and will not be synced again until cleared from the dashboard.`,
    severity: 'critical',
  });
}

/**
 * Process a list of evaluations sequentially. Guarded so only one cycle runs at a time.
 */
export async function applyChangedEvaluations(evals: DemandEvaluation[]): Promise<void> {
  if (executing) {
    log.debug('Sync cycle already in progress, skipping');
    return;
  }
  executing = true;
  try {
    const changed = evals.filter((e) => e.changed);
    if (changed.length === 0) return;
    log.info({ count: changed.length }, 'Applying changed evaluations');
    for (const ev of changed) {
      try {
        await applyEvaluation(ev);
      } catch (err) {
        log.error({ err, ev }, 'Unexpected error applying evaluation');
      }
    }
  } finally {
    executing = false;
  }
}
