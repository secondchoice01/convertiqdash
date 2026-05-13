import { Request, Response, Router } from 'express';
import { pool } from '../db/pool.js';
import { audit } from '../db/audit.js';
import { requireAuth, requireAdmin } from './auth.js';
import { evaluateAllDemand, getRuntimeSettings } from '../core/demand-engine.js';
import { applyChangedEvaluations } from '../core/sync-executor.js';

export const dashboardRouter = Router();
dashboardRouter.use(requireAuth);

dashboardRouter.get('/status', async (_req: Request, res: Response) => {
  const settings = await getRuntimeSettings();
  const { rows: vendors } = await pool.query(`
    SELECT v.id, v.code, v.display_name, v.enabled, v.in_error_state, v.last_error, v.last_error_at,
           COUNT(vs.id)::int AS source_count
      FROM vendors v
      LEFT JOIN vendor_sources vs ON vs.vendor_id = v.id
     GROUP BY v.id
     ORDER BY v.display_name
  `);
  const { rows: sources } = await pool.query(`
    SELECT vs.id, vs.vendor_id, v.code AS vendor_code, v.display_name AS vendor_name,
           vs.portal_source_name, vs.boberdoo_source_name, vs.internal_name,
           vs.desired_state, vs.actual_state, vs.last_sync_at, vs.last_sync_success,
           vs.consecutive_failures, vs.manual_override, vs.enabled,
           (SELECT json_agg(json_build_object('id', fsm.id, 'label', fsm.filter_set_label, 'enabled', fsm.enabled))
              FROM filter_set_mappings fsm WHERE fsm.vendor_source_id = vs.id) AS mappings
      FROM vendor_sources vs
      JOIN vendors v ON v.id = vs.vendor_id
     ORDER BY v.display_name, vs.portal_source_name
  `);
  res.json({ settings, vendors, sources });
});

dashboardRouter.get('/evaluate', async (_req: Request, res: Response) => {
  const settings = await getRuntimeSettings();
  const evals = await evaluateAllDemand(settings.killSwitch, settings.minBalanceCents);
  res.json({ settings, evaluations: evals });
});

dashboardRouter.post('/sync-now', requireAdmin, async (req: Request, res: Response) => {
  const settings = await getRuntimeSettings();
  const evals = await evaluateAllDemand(settings.killSwitch, settings.minBalanceCents);
  const changed = evals.filter((e) => e.changed);
  await audit({
    category: 'manual',
    action: 'sync_now',
    actor: req.session.username,
    message: `Manual sync triggered (${changed.length} changes)`,
  });
  applyChangedEvaluations(evals).catch(() => {}); // fire and forget
  res.json({ ok: true, queued: changed.length });
});

dashboardRouter.post('/settings/dry-run', requireAdmin, async (req: Request, res: Response) => {
  const { enabled } = req.body;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be boolean' });
  await pool.query(
    `UPDATE system_settings SET value = $1::jsonb, updated_at = NOW(), updated_by = $2 WHERE key = 'dry_run'`,
    [JSON.stringify(enabled), req.session.username ?? 'system'],
  );
  await audit({
    category: 'system',
    action: 'set_dry_run',
    actor: req.session.username,
    message: `Dry run set to ${enabled}`,
  });
  res.json({ ok: true });
});

dashboardRouter.post('/settings/kill-switch', requireAdmin, async (req: Request, res: Response) => {
  const { engaged } = req.body;
  if (typeof engaged !== 'boolean') return res.status(400).json({ error: 'engaged must be boolean' });
  await pool.query(
    `UPDATE system_settings SET value = $1::jsonb, updated_at = NOW(), updated_by = $2 WHERE key = 'kill_switch_engaged'`,
    [JSON.stringify(engaged), req.session.username ?? 'system'],
  );
  await audit({
    category: 'system',
    level: engaged ? 'warn' : 'info',
    action: 'kill_switch',
    actor: req.session.username,
    message: `Kill switch ${engaged ? 'ENGAGED' : 'released'}`,
  });
  if (engaged) {
    // Trigger immediate sync to pause everything
    const settings = await getRuntimeSettings();
    const evals = await evaluateAllDemand(settings.killSwitch, settings.minBalanceCents);
    applyChangedEvaluations(evals).catch(() => {});
  }
  res.json({ ok: true });
});

dashboardRouter.post('/sources/:id/override', requireAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { override } = req.body; // 'force_active' | 'force_paused' | null
  if (override !== null && override !== 'force_active' && override !== 'force_paused') {
    return res.status(400).json({ error: 'invalid override value' });
  }
  await pool.query(
    `UPDATE vendor_sources
        SET manual_override = $1,
            manual_override_by = $2,
            manual_override_at = NOW()
      WHERE id = $3`,
    [override, req.session.username ?? null, id],
  );
  await audit({
    category: 'manual',
    vendor_source_id: id,
    action: 'set_override',
    actor: req.session.username,
    message: `Manual override set to ${override ?? 'none'}`,
  });
  res.json({ ok: true });
});

dashboardRouter.post('/vendors/:id/clear-error', requireAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  await pool.query(
    `UPDATE vendors SET in_error_state = false, last_error = NULL, last_error_at = NULL WHERE id = $1`,
    [id],
  );
  await pool.query(
    `UPDATE vendor_sources SET consecutive_failures = 0 WHERE vendor_id = $1`,
    [id],
  );
  await audit({
    category: 'manual',
    vendor_id: id,
    action: 'clear_error_state',
    actor: req.session.username,
    message: 'Vendor error state cleared',
  });
  res.json({ ok: true });
});

dashboardRouter.get('/mappings', async (_req: Request, res: Response) => {
  const { rows } = await pool.query(`
    SELECT fsm.id, fsm.filter_set_label, fsm.enabled,
           vs.id AS vendor_source_id, vs.portal_source_name,
           v.code AS vendor_code, v.display_name AS vendor_name
      FROM filter_set_mappings fsm
      JOIN vendor_sources vs ON vs.id = fsm.vendor_source_id
      JOIN vendors v ON v.id = vs.vendor_id
     ORDER BY fsm.filter_set_label
  `);
  res.json({ mappings: rows });
});

dashboardRouter.post('/mappings', requireAdmin, async (req: Request, res: Response) => {
  const { filter_set_label, vendor_source_id, enabled } = req.body;
  if (!filter_set_label || !vendor_source_id) {
    return res.status(400).json({ error: 'filter_set_label and vendor_source_id required' });
  }
  await pool.query(
    `INSERT INTO filter_set_mappings (filter_set_label, vendor_source_id, enabled)
     VALUES ($1, $2, $3)
     ON CONFLICT (filter_set_label, vendor_source_id) DO UPDATE SET enabled = $3`,
    [filter_set_label, vendor_source_id, enabled ?? true],
  );
  await audit({
    category: 'manual',
    action: 'upsert_mapping',
    actor: req.session.username,
    message: `Mapping: "${filter_set_label}" -> vendor_source_id=${vendor_source_id}`,
  });
  res.json({ ok: true });
});

dashboardRouter.delete('/mappings/:id', requireAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  await pool.query(`DELETE FROM filter_set_mappings WHERE id = $1`, [id]);
  await audit({
    category: 'manual',
    action: 'delete_mapping',
    actor: req.session.username,
    message: `Mapping id=${id} deleted`,
  });
  res.json({ ok: true });
});

dashboardRouter.get('/audit', async (req: Request, res: Response) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const { rows } = await pool.query(
    `SELECT a.id, a.event_time, a.category, a.level, a.action, a.result, a.message, a.actor, a.dry_run,
            v.code AS vendor_code, vs.portal_source_name
       FROM audit_log a
       LEFT JOIN vendors v ON v.id = a.vendor_id
       LEFT JOIN vendor_sources vs ON vs.id = a.vendor_source_id
      ORDER BY a.event_time DESC
      LIMIT $1`,
    [limit],
  );
  res.json({ entries: rows });
});

dashboardRouter.get('/buyers', async (_req: Request, res: Response) => {
  const { rows } = await pool.query(`
    SELECT filter_set_label, partner_id, partner_name,
           is_active, balance_cents, balance_known,
           daily_limit_reached, monthly_max_reached, last_seen_at
      FROM buyer_filter_sets
     ORDER BY filter_set_label, partner_name NULLS LAST
  `);
  res.json({ buyers: rows });
});
