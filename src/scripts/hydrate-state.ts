/**
 * Hydration script. Run once after initial setup to populate buyer_filter_sets
 * with the current state from Boberdoo. After this, webhooks will keep state
 * fresh.
 *
 * Usage: npm run hydrate
 *
 * If Boberdoo's API isn't returning the expected functions, this script prints
 * what it found and exits gracefully. You can then either:
 *   - work with your Boberdoo rep to enable the right API functions, or
 *   - manually populate the buyer_filter_sets table via the dashboard / SQL
 */
import 'dotenv/config';
import { boberdooApi } from '../integrations/boberdoo/api.js';
import { pool, shutdownDb } from '../db/pool.js';
import { logger } from '../utils/logger.js';

async function main() {
  logger.info('Starting Boberdoo state hydration');

  const partners = await boberdooApi.listPartners();
  if (!partners) {
    logger.warn('Could not retrieve partners from Boberdoo API. Check that your API key has access to a partner-listing function (getPartners, listPartners, etc.).');
  } else {
    logger.info({ count: partners.length }, 'Retrieved partners');
  }

  const filterSets = await boberdooApi.listFilterSets();
  if (!filterSets) {
    logger.warn('Could not retrieve filter sets from Boberdoo API.');
  } else {
    logger.info({ count: filterSets.length }, 'Retrieved filter sets');
  }

  if (!filterSets || !partners) {
    logger.error('Hydration incomplete. Populate buyer_filter_sets via webhooks or the dashboard.');
    return;
  }

  const partnerById = new Map(partners.map((p) => [p.id, p]));
  let upserted = 0;
  for (const fs of filterSets) {
    const partner = partnerById.get(fs.partnerId);
    await pool.query(
      `INSERT INTO buyer_filter_sets (
          filter_set_id, filter_set_label, partner_id, partner_name,
          is_active, balance_cents, balance_known, last_seen_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (filter_set_id, partner_id) DO UPDATE SET
          filter_set_label = EXCLUDED.filter_set_label,
          partner_name     = COALESCE(EXCLUDED.partner_name, buyer_filter_sets.partner_name),
          is_active        = COALESCE(EXCLUDED.is_active, buyer_filter_sets.is_active),
          balance_cents    = COALESCE(EXCLUDED.balance_cents, buyer_filter_sets.balance_cents),
          balance_known    = (buyer_filter_sets.balance_known OR EXCLUDED.balance_known),
          last_seen_at     = NOW()`,
      [
        fs.id,
        fs.label ?? 'UNKNOWN',
        fs.partnerId,
        partner?.name ?? null,
        fs.isActive ?? null,
        partner?.balanceCents ?? null,
        partner?.balanceCents !== undefined,
      ],
    );
    upserted++;
  }
  logger.info({ upserted }, 'Hydration complete');
}

main()
  .catch((err) => {
    logger.error({ err }, 'Hydration failed');
    process.exitCode = 1;
  })
  .finally(() => shutdownDb());
