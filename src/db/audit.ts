import { pool } from './pool.js';
import { AuditLogEntry } from './types.js';
import { logger } from '../utils/logger.js';

export async function audit(entry: AuditLogEntry): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO audit_log
        (category, level, vendor_id, vendor_source_id, action, result, message, context, actor, dry_run)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`,
      [
        entry.category,
        entry.level ?? 'info',
        entry.vendor_id ?? null,
        entry.vendor_source_id ?? null,
        entry.action ?? null,
        entry.result ?? null,
        entry.message ?? null,
        entry.context ? JSON.stringify(entry.context) : null,
        entry.actor ?? 'system',
        entry.dry_run ?? false,
      ],
    );
  } catch (err) {
    // never let audit failure break the request
    logger.error({ err, entry }, 'Failed to write audit log');
  }
}
