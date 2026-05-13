export type DesiredState = 'active' | 'paused' | 'unknown';
export type ActualState = 'active' | 'paused' | 'unknown';
export type ManualOverride = 'force_active' | 'force_paused' | null;

export interface Vendor {
  id: number;
  code: string;
  display_name: string;
  adapter: string;
  portal_url: string;
  enabled: boolean;
  in_error_state: boolean;
  last_error: string | null;
  last_error_at: Date | null;
}

export interface VendorSource {
  id: number;
  vendor_id: number;
  portal_source_name: string;
  portal_source_ref: string | null;
  boberdoo_source_name: string;
  boberdoo_source_id: number | null;
  internal_name: string | null;
  desired_state: DesiredState;
  actual_state: ActualState;
  last_sync_at: Date | null;
  last_sync_success: boolean | null;
  consecutive_failures: number;
  enabled: boolean;
  manual_override: ManualOverride;
  manual_override_by: string | null;
  manual_override_at: Date | null;
}

export interface FilterSetMapping {
  id: number;
  filter_set_label: string;
  vendor_source_id: number;
  enabled: boolean;
}

export interface BuyerFilterSet {
  id: number;
  filter_set_id: string;
  filter_set_label: string;
  partner_id: string;
  partner_name: string | null;
  is_active: boolean;
  balance_cents: number | null;
  balance_known: boolean;
  daily_limit_reached: boolean;
  monthly_max_reached: boolean;
  last_seen_at: Date;
}

export interface AuditLogEntry {
  category: 'webhook' | 'sync' | 'vendor_action' | 'manual' | 'system' | 'auth';
  level?: 'info' | 'warn' | 'error';
  vendor_id?: number | null;
  vendor_source_id?: number | null;
  action?: string;
  result?: 'success' | 'failure' | 'noop' | 'dry_run';
  message?: string;
  context?: Record<string, unknown>;
  actor?: string;
  dry_run?: boolean;
}
