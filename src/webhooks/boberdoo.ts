import { Request, Response, Router } from 'express';
import { pool } from '../db/pool.js';
import { audit } from '../db/audit.js';
import { getConfig } from '../config.js';
import { childLogger } from '../utils/logger.js';
import { evaluateForLabel, getRuntimeSettings } from '../core/demand-engine.js';
import { applyChangedEvaluations } from '../core/sync-executor.js';

const log = childLogger({ module: 'boberdoo-webhook' });
const cfg = getConfig();

export const boberdooWebhookRouter = Router();

/**
 * Authenticate webhook requests. Boberdoo can be configured to send a custom
 * header or to include the secret in the URL path. We accept either:
 *   - X-Webhook-Secret header
 *   - ?secret= query param
 */
function verifySecret(req: Request): boolean {
  const provided =
    (req.headers['x-webhook-secret'] as string | undefined) ??
    (typeof req.query.secret === 'string' ? req.query.secret : undefined);
  return provided === cfg.WEBHOOK_SHARED_SECRET;
}

/**
 * Generic intake endpoint. Boberdoo can be configured per event-type to POST
 * here, e.g. /webhooks/boberdoo/filter-set-updated.
 *
 * Payload field naming varies by Boberdoo install (magic strings are user-defined),
 * so we accept several common spellings.
 */
boberdooWebhookRouter.post('/:eventType', async (req: Request, res: Response) => {
  if (!verifySecret(req)) {
    log.warn({ ip: req.ip, eventType: req.params.eventType }, 'Webhook rejected: bad secret');
    return res.status(401).json({ error: 'unauthorized' });
  }

  const eventType = req.params.eventType;
  const payload = req.body ?? {};
  const sourceIp = req.ip ?? null;

  // Persist raw payload first - we don't want to lose it if processing fails.
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO webhook_events (event_type, source_ip, payload) VALUES ($1, $2, $3::jsonb) RETURNING id`,
    [eventType, sourceIp, JSON.stringify(payload)],
  );
  const webhookEventId = rows[0].id;

  try {
    await processEvent(eventType, payload);
    await pool.query(
      `UPDATE webhook_events SET processed_at = NOW(), processed_ok = true WHERE id = $1`,
      [webhookEventId],
    );
    res.json({ ok: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ err: msg, eventType }, 'Webhook processing failed');
    await pool.query(
      `UPDATE webhook_events SET processed_at = NOW(), processed_ok = false, error_message = $1 WHERE id = $2`,
      [msg, webhookEventId],
    );
    // Still return 200 so Boberdoo doesn't retry-storm us; we have the raw payload.
    res.json({ ok: false, error: msg });
  }
});

interface NormalizedFilterSetEvent {
  kind: 'filter_set_state';
  filter_set_id: string;
  filter_set_label: string;
  partner_id: string;
  partner_name?: string;
  is_active?: boolean;
  balance_cents?: number;
  daily_limit_reached?: boolean;
  monthly_max_reached?: boolean;
}

interface NormalizedPartnerEvent {
  kind: 'partner_state';
  partner_id: string;
  partner_name?: string;
  is_active?: boolean;
  balance_cents?: number;
}

type NormalizedEvent = NormalizedFilterSetEvent | NormalizedPartnerEvent;

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.length > 0) return v;
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

function pickBool(obj: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      const low = v.toLowerCase();
      if (['true', 'active', '1', 'yes', 'on'].includes(low)) return true;
      if (['false', 'inactive', 'paused', '0', 'no', 'off'].includes(low)) return false;
    }
    if (typeof v === 'number') return v !== 0;
  }
  return undefined;
}

function pickBalanceCents(obj: Record<string, unknown>): number | undefined {
  // Possible field names from Boberdoo magic strings: balance, partner_balance, accountBalance
  for (const k of ['balance', 'partner_balance', 'accountBalance', 'account_balance', 'AccountBalance']) {
    const v = obj[k];
    if (typeof v === 'number') return Math.round(v * 100);
    if (typeof v === 'string') {
      const cleaned = v.replace(/[^0-9.\-]/g, '');
      const n = Number(cleaned);
      if (!Number.isNaN(n)) return Math.round(n * 100);
    }
  }
  return undefined;
}

function normalize(eventType: string, payload: Record<string, unknown>): NormalizedEvent | null {
  const filter_set_id = pickString(payload, ['filter_set_id', 'filterSetID', 'FilterSetID', 'fs_id']);
  const filter_set_label = pickString(payload, [
    'filter_set_label',
    'filterSetLabel',
    'FilterSetLabel',
    'filter_set_name',
    'fs_label',
  ]);
  const partner_id = pickString(payload, ['partner_id', 'partnerID', 'PartnerID', 'broker_id', 'BrokerID']);
  const partner_name = pickString(payload, ['partner_name', 'partnerName', 'PartnerName', 'company', 'CompanyName']);

  if (filter_set_id && filter_set_label && partner_id) {
    return {
      kind: 'filter_set_state',
      filter_set_id,
      filter_set_label,
      partner_id,
      partner_name,
      is_active: pickBool(payload, ['is_active', 'isActive', 'active', 'status', 'enabled']),
      balance_cents: pickBalanceCents(payload),
      daily_limit_reached: pickBool(payload, ['daily_limit_reached', 'dailyLimitReached']),
      monthly_max_reached: pickBool(payload, ['monthly_max_reached', 'monthlyMaxReached']),
    };
  }

  if (partner_id) {
    return {
      kind: 'partner_state',
      partner_id,
      partner_name,
      is_active: pickBool(payload, ['is_active', 'isActive', 'active', 'status', 'enabled', 'account_status']),
      balance_cents: pickBalanceCents(payload),
    };
  }

  log.warn({ eventType, payloadKeys: Object.keys(payload) }, 'Could not normalize webhook payload');
  return null;
}

async function processEvent(eventType: string, payload: Record<string, unknown>): Promise<void> {
  const ev = normalize(eventType, payload);
  if (!ev) return;

  await audit({
    category: 'webhook',
    message: `Received ${eventType}`,
    context: { kind: ev.kind, ...('filter_set_label' in ev ? { filter_set_label: ev.filter_set_label } : {}), partner_id: ev.partner_id },
  });

  let affectedLabels: string[] = [];

  if (ev.kind === 'filter_set_state') {
    await upsertFilterSetState(ev);
    affectedLabels = [ev.filter_set_label];
  } else {
    // Partner-level event: update balance/state for all that partner's filter sets
    const updated = await updatePartnerLevelState(ev);
    affectedLabels = updated;
  }

  // Trigger demand re-evaluation for affected labels
  for (const label of affectedLabels) {
    const evals = await evaluateForLabel(label);
    if (evals.some((e) => e.changed)) {
      // Don't await; fire-and-forget to keep webhook response snappy
      applyChangedEvaluations(evals).catch((err) =>
        log.error({ err, label }, 'applyChangedEvaluations failed'),
      );
    }
  }
}

async function upsertFilterSetState(ev: NormalizedFilterSetEvent): Promise<void> {
  await pool.query(
    `INSERT INTO buyer_filter_sets (
        filter_set_id, filter_set_label, partner_id, partner_name,
        is_active, balance_cents, balance_known,
        daily_limit_reached, monthly_max_reached, last_seen_at
      ) VALUES ($1, $2, $3, $4,
                COALESCE($5, false),
                $6, $7,
                COALESCE($8, false), COALESCE($9, false), NOW())
     ON CONFLICT (filter_set_id, partner_id) DO UPDATE SET
        filter_set_label    = EXCLUDED.filter_set_label,
        partner_name        = COALESCE(EXCLUDED.partner_name, buyer_filter_sets.partner_name),
        is_active           = COALESCE($5, buyer_filter_sets.is_active),
        balance_cents       = COALESCE($6, buyer_filter_sets.balance_cents),
        balance_known       = (buyer_filter_sets.balance_known OR $7),
        daily_limit_reached = COALESCE($8, buyer_filter_sets.daily_limit_reached),
        monthly_max_reached = COALESCE($9, buyer_filter_sets.monthly_max_reached),
        last_seen_at        = NOW()`,
    [
      ev.filter_set_id,
      ev.filter_set_label,
      ev.partner_id,
      ev.partner_name ?? null,
      ev.is_active ?? null,
      ev.balance_cents ?? null,
      ev.balance_cents !== undefined,
      ev.daily_limit_reached ?? null,
      ev.monthly_max_reached ?? null,
    ],
  );
}

async function updatePartnerLevelState(ev: NormalizedPartnerEvent): Promise<string[]> {
  const { rows } = await pool.query<{ filter_set_label: string }>(
    `UPDATE buyer_filter_sets
        SET is_active     = COALESCE($1, is_active),
            balance_cents = COALESCE($2, balance_cents),
            balance_known = (balance_known OR $3),
            partner_name  = COALESCE($4, partner_name),
            last_seen_at  = NOW()
      WHERE partner_id = $5
      RETURNING filter_set_label`,
    [
      ev.is_active ?? null,
      ev.balance_cents ?? null,
      ev.balance_cents !== undefined,
      ev.partner_name ?? null,
      ev.partner_id,
    ],
  );
  return [...new Set(rows.map((r) => r.filter_set_label))];
}
