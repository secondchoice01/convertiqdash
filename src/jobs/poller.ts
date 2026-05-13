import { pool } from '../db/pool.js';
import { boberdooApi } from '../integrations/boberdoo/api.js';
import { childLogger } from '../utils/logger.js';
import { getConfig } from '../config.js';
import { evaluateAllDemand, getRuntimeSettings } from '../core/demand-engine.js';
import { applyChangedEvaluations } from '../core/sync-executor.js';

const log = childLogger({ module: 'poller' });
const cfg = getConfig();

let interval: NodeJS.Timeout | null = null;

export function startPoller(): void {
  if (interval) return;
  const ms = cfg.BOBERDOO_POLL_INTERVAL_SECONDS * 1000;
  log.info({ intervalSeconds: cfg.BOBERDOO_POLL_INTERVAL_SECONDS }, 'Starting Boberdoo poller');
  // Stagger first run so app finishes booting cleanly
  setTimeout(() => {
    runOnce().catch((err) => log.error({ err }, 'Poller cycle failed'));
    interval = setInterval(() => {
      runOnce().catch((err) => log.error({ err }, 'Poller cycle failed'));
    }, ms);
  }, 5_000);
}

export function stopPoller(): void {
  if (interval) clearInterval(interval);
  interval = null;
}

async function runOnce(): Promise<void> {
  // 1. Reconcile partner balances and statuses from the API (if available)
  await refreshPartnerBalances();

  // 2. Evaluate demand and apply
  const settings = await getRuntimeSettings();
  const evals = await evaluateAllDemand(settings.killSwitch, settings.minBalanceCents);
  await applyChangedEvaluations(evals);
}

async function refreshPartnerBalances(): Promise<void> {
  try {
    const partners = await boberdooApi.listPartners();
    if (!partners) {
      log.debug('Boberdoo API listPartners not available; skipping balance refresh');
      return;
    }
    for (const p of partners) {
      await pool.query(
        `UPDATE buyer_filter_sets
            SET balance_cents = COALESCE($1, balance_cents),
                balance_known = (balance_known OR $2),
                is_active     = COALESCE($3, is_active),
                partner_name  = COALESCE($4, partner_name),
                last_seen_at  = NOW()
          WHERE partner_id = $5`,
        [
          p.balanceCents ?? null,
          p.balanceCents !== undefined,
          p.isActive ?? null,
          p.name ?? null,
          p.id,
        ],
      );
    }
    log.debug({ count: partners.length }, 'Partner balances refreshed from API');
  } catch (err) {
    log.error({ err }, 'Partner balance refresh failed');
  }
}
