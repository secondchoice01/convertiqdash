import { pool } from '../db/pool.js';
import { DesiredState, VendorSource } from '../db/types.js';
import { childLogger } from '../utils/logger.js';

const log = childLogger({ module: 'demand-engine' });

export interface DemandEvaluation {
  vendor_source_id: number;
  vendor_code: string;
  portal_source_name: string;
  current_desired: DesiredState;
  computed_desired: DesiredState;
  changed: boolean;
  reason: string;
  active_funded_buyers: Array<{
    partner_id: string;
    partner_name: string | null;
    filter_set_id: string;
    filter_set_label: string;
    balance_cents: number | null;
  }>;
  blocked_buyers: Array<{
    partner_id: string;
    partner_name: string | null;
    reason: string;
  }>;
}

interface DemandRow {
  vendor_source_id: number;
  vendor_code: string;
  portal_source_name: string;
  current_desired: DesiredState;
  manual_override: 'force_active' | 'force_paused' | null;
  filter_set_label: string | null;
  filter_set_id: string | null;
  partner_id: string | null;
  partner_name: string | null;
  is_active: boolean | null;
  balance_cents: number | null;
  balance_known: boolean | null;
  daily_limit_reached: boolean | null;
  monthly_max_reached: boolean | null;
}

/**
 * For every active vendor source, compute the demand state.
 * A source should be ACTIVE if at least one mapped filter set has at least one
 * buyer who is is_active AND funded (balance > min OR balance unknown — see policy below)
 * AND not daily-limit or monthly-max blocked.
 *
 * Manual overrides take precedence.
 * Kill switch takes precedence over everything.
 */
export async function evaluateAllDemand(killSwitch: boolean, minBalanceCents: number): Promise<DemandEvaluation[]> {
  const { rows } = await pool.query<DemandRow>(`
    SELECT
      vs.id            AS vendor_source_id,
      v.code           AS vendor_code,
      vs.portal_source_name,
      vs.desired_state AS current_desired,
      vs.manual_override,
      fsm.filter_set_label,
      bfs.filter_set_id,
      bfs.partner_id,
      bfs.partner_name,
      bfs.is_active,
      bfs.balance_cents,
      bfs.balance_known,
      bfs.daily_limit_reached,
      bfs.monthly_max_reached
    FROM vendor_sources vs
    JOIN vendors v             ON v.id = vs.vendor_id
    LEFT JOIN filter_set_mappings fsm
      ON fsm.vendor_source_id = vs.id AND fsm.enabled = true
    LEFT JOIN buyer_filter_sets bfs
      ON bfs.filter_set_label = fsm.filter_set_label
    WHERE vs.enabled = true AND v.enabled = true
    ORDER BY vs.id
  `);

  // Group rows by vendor_source_id
  const grouped = new Map<number, DemandRow[]>();
  for (const r of rows) {
    const list = grouped.get(r.vendor_source_id) ?? [];
    list.push(r);
    grouped.set(r.vendor_source_id, list);
  }

  const results: DemandEvaluation[] = [];

  for (const [vsId, rs] of grouped) {
    const head = rs[0];
    const evaluation: DemandEvaluation = {
      vendor_source_id: vsId,
      vendor_code: head.vendor_code,
      portal_source_name: head.portal_source_name,
      current_desired: head.current_desired,
      computed_desired: 'paused',
      changed: false,
      reason: '',
      active_funded_buyers: [],
      blocked_buyers: [],
    };

    if (killSwitch) {
      evaluation.computed_desired = 'paused';
      evaluation.reason = 'Kill switch engaged';
      evaluation.changed = head.current_desired !== 'paused';
      results.push(evaluation);
      continue;
    }

    if (head.manual_override === 'force_active') {
      evaluation.computed_desired = 'active';
      evaluation.reason = 'Manual override: force_active';
      evaluation.changed = head.current_desired !== 'active';
      results.push(evaluation);
      continue;
    }
    if (head.manual_override === 'force_paused') {
      evaluation.computed_desired = 'paused';
      evaluation.reason = 'Manual override: force_paused';
      evaluation.changed = head.current_desired !== 'paused';
      results.push(evaluation);
      continue;
    }

    // Evaluate each (partner, filter_set) tuple
    for (const r of rs) {
      if (!r.partner_id || !r.filter_set_id) continue;

      const buyerInfo = {
        partner_id: r.partner_id,
        partner_name: r.partner_name,
        filter_set_id: r.filter_set_id,
        filter_set_label: r.filter_set_label!,
        balance_cents: r.balance_cents,
      };

      if (!r.is_active) {
        evaluation.blocked_buyers.push({
          partner_id: r.partner_id,
          partner_name: r.partner_name,
          reason: 'filter_set_paused',
        });
        continue;
      }
      if (r.daily_limit_reached) {
        evaluation.blocked_buyers.push({
          partner_id: r.partner_id,
          partner_name: r.partner_name,
          reason: 'daily_limit_reached',
        });
        continue;
      }
      if (r.monthly_max_reached) {
        evaluation.blocked_buyers.push({
          partner_id: r.partner_id,
          partner_name: r.partner_name,
          reason: 'monthly_max_reached',
        });
        continue;
      }
      // Balance check: if balance is known and <= min, block.
      // If balance is unknown, we assume funded (Boberdoo may not always send balance with every event).
      if (r.balance_known && (r.balance_cents ?? 0) <= minBalanceCents) {
        evaluation.blocked_buyers.push({
          partner_id: r.partner_id,
          partner_name: r.partner_name,
          reason: 'insufficient_balance',
        });
        continue;
      }

      evaluation.active_funded_buyers.push(buyerInfo);
    }

    if (evaluation.active_funded_buyers.length > 0) {
      evaluation.computed_desired = 'active';
      evaluation.reason = `${evaluation.active_funded_buyers.length} active+funded buyer(s)`;
    } else {
      evaluation.computed_desired = 'paused';
      evaluation.reason =
        evaluation.blocked_buyers.length > 0
          ? `No active+funded buyers (${evaluation.blocked_buyers.length} blocked)`
          : 'No buyers configured / matched';
    }
    evaluation.changed = head.current_desired !== evaluation.computed_desired;
    results.push(evaluation);
  }

  // Also include vendor_sources with no mapping rows at all (paused by default)
  const allSources = await pool.query<{
    id: number;
    code: string;
    portal_source_name: string;
    desired_state: DesiredState;
  }>(`
    SELECT vs.id, v.code, vs.portal_source_name, vs.desired_state
      FROM vendor_sources vs
      JOIN vendors v ON v.id = vs.vendor_id
     WHERE vs.enabled = true AND v.enabled = true
  `);
  for (const s of allSources.rows) {
    if (!grouped.has(s.id)) {
      results.push({
        vendor_source_id: s.id,
        vendor_code: s.code,
        portal_source_name: s.portal_source_name,
        current_desired: s.desired_state,
        computed_desired: killSwitch ? 'paused' : 'paused',
        changed: s.desired_state !== 'paused',
        reason: 'No filter set mappings configured',
        active_funded_buyers: [],
        blocked_buyers: [],
      });
    }
  }

  log.debug({ count: results.length, changed: results.filter((r) => r.changed).length }, 'Demand evaluated');
  return results;
}

export async function evaluateForLabel(filterSetLabel: string): Promise<DemandEvaluation[]> {
  const { rows } = await pool.query<{ vendor_source_id: number }>(
    `SELECT DISTINCT vendor_source_id FROM filter_set_mappings WHERE filter_set_label = $1 AND enabled = true`,
    [filterSetLabel],
  );
  if (rows.length === 0) return [];

  const settings = await getRuntimeSettings();
  const all = await evaluateAllDemand(settings.killSwitch, settings.minBalanceCents);
  const ids = new Set(rows.map((r) => r.vendor_source_id));
  return all.filter((e) => ids.has(e.vendor_source_id));
}

export async function getRuntimeSettings(): Promise<{
  dryRun: boolean;
  killSwitch: boolean;
  minBalanceCents: number;
}> {
  const { rows } = await pool.query<{ key: string; value: unknown }>(
    `SELECT key, value FROM system_settings WHERE key IN ('dry_run','kill_switch_engaged','min_buyer_balance_cents')`,
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    dryRun: map.get('dry_run') === true,
    killSwitch: map.get('kill_switch_engaged') === true,
    minBalanceCents: Number(map.get('min_buyer_balance_cents') ?? 0),
  };
}
