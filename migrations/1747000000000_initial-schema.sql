-- ============================================================================
-- ConvertIQ Sync - Core Schema
-- ============================================================================

-- VENDORS: each lead vendor (Fuego, NextGen, etc.)
CREATE TABLE vendors (
  id              SERIAL PRIMARY KEY,
  code            TEXT NOT NULL UNIQUE,           -- 'fuego', 'nextgen'
  display_name    TEXT NOT NULL,                  -- 'Fuego Leads'
  adapter         TEXT NOT NULL,                  -- module name: 'fuego'
  portal_url      TEXT NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT true,  -- if false, sync engine ignores this vendor
  in_error_state  BOOLEAN NOT NULL DEFAULT false, -- set to true after max retries failed
  last_error      TEXT,
  last_error_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- VENDOR_SOURCES: each lead source/campaign within a vendor portal
-- e.g. "Dozer Health - Shared Health Leads" inside Fuego
CREATE TABLE vendor_sources (
  id                      SERIAL PRIMARY KEY,
  vendor_id               INTEGER NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  portal_source_name      TEXT NOT NULL,          -- the EXACT label in the vendor portal
  portal_source_ref       TEXT,                   -- optional: ID/selector hint for the adapter
  boberdoo_source_name    TEXT NOT NULL,          -- 'Fuego_Shared_DIRECTPOST'
  boberdoo_source_id      INTEGER,                -- 469
  internal_name           TEXT,                   -- friendly display name
  desired_state           TEXT NOT NULL DEFAULT 'unknown',  -- 'active' | 'paused' | 'unknown'
  actual_state            TEXT NOT NULL DEFAULT 'unknown',  -- last confirmed state in vendor portal
  last_sync_at            TIMESTAMPTZ,
  last_sync_success       BOOLEAN,
  consecutive_failures    INTEGER NOT NULL DEFAULT 0,
  enabled                 BOOLEAN NOT NULL DEFAULT true,
  manual_override         TEXT,                   -- 'force_active' | 'force_paused' | NULL
  manual_override_by      TEXT,
  manual_override_at      TIMESTAMPTZ,
  notes                   TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (vendor_id, portal_source_name)
);

CREATE INDEX idx_vendor_sources_vendor ON vendor_sources(vendor_id);
CREATE INDEX idx_vendor_sources_desired_state ON vendor_sources(desired_state);

-- FILTER_SET_MAPPINGS: Boberdoo filter-set-label -> vendor_source
-- The canonical join key on the Boberdoo side is the Filter Set Label.
CREATE TABLE filter_set_mappings (
  id                  SERIAL PRIMARY KEY,
  filter_set_label    TEXT NOT NULL,              -- 'Fire Shared'
  vendor_source_id    INTEGER NOT NULL REFERENCES vendor_sources(id) ON DELETE CASCADE,
  enabled             BOOLEAN NOT NULL DEFAULT true,
  notes               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (filter_set_label, vendor_source_id)
);

CREATE INDEX idx_fsm_label ON filter_set_mappings(filter_set_label);
CREATE INDEX idx_fsm_vendor_source ON filter_set_mappings(vendor_source_id);

-- BUYER_FILTER_SETS: the Boberdoo-side state per (partner, filter_set)
-- We track every individual filter set status we receive via webhooks.
CREATE TABLE buyer_filter_sets (
  id                  SERIAL PRIMARY KEY,
  filter_set_id       TEXT NOT NULL,              -- Boberdoo internal filter set ID (string-safe)
  filter_set_label    TEXT NOT NULL,
  partner_id          TEXT NOT NULL,
  partner_name        TEXT,
  is_active           BOOLEAN NOT NULL DEFAULT false,
  balance_cents       BIGINT,                     -- partner account balance, in cents
  balance_known       BOOLEAN NOT NULL DEFAULT false,
  daily_limit_reached BOOLEAN NOT NULL DEFAULT false,
  monthly_max_reached BOOLEAN NOT NULL DEFAULT false,
  last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (filter_set_id, partner_id)
);

CREATE INDEX idx_bfs_label ON buyer_filter_sets(filter_set_label);
CREATE INDEX idx_bfs_partner ON buyer_filter_sets(partner_id);
CREATE INDEX idx_bfs_active ON buyer_filter_sets(is_active);

-- AUDIT_LOG: every action the system takes
CREATE TABLE audit_log (
  id                  BIGSERIAL PRIMARY KEY,
  event_time          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  category            TEXT NOT NULL,              -- 'webhook' | 'sync' | 'vendor_action' | 'manual' | 'system' | 'auth'
  level               TEXT NOT NULL DEFAULT 'info', -- 'info' | 'warn' | 'error'
  vendor_id           INTEGER REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_source_id    INTEGER REFERENCES vendor_sources(id) ON DELETE SET NULL,
  action              TEXT,                       -- 'toggle_on' | 'toggle_off' | 'login' | 'verify' | etc
  result              TEXT,                       -- 'success' | 'failure' | 'noop' | 'dry_run'
  message             TEXT,
  context             JSONB,
  actor               TEXT,                       -- 'system' | username
  dry_run             BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX idx_audit_time ON audit_log(event_time DESC);
CREATE INDEX idx_audit_vendor ON audit_log(vendor_id);
CREATE INDEX idx_audit_vendor_source ON audit_log(vendor_source_id);
CREATE INDEX idx_audit_category ON audit_log(category);
CREATE INDEX idx_audit_level ON audit_log(level);

-- WEBHOOK_EVENTS: raw inbound webhook payloads for forensics
CREATE TABLE webhook_events (
  id              BIGSERIAL PRIMARY KEY,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_type      TEXT NOT NULL,
  source_ip       TEXT,
  payload         JSONB NOT NULL,
  processed_at    TIMESTAMPTZ,
  processed_ok    BOOLEAN,
  error_message   TEXT
);

CREATE INDEX idx_webhook_received ON webhook_events(received_at DESC);
CREATE INDEX idx_webhook_processed ON webhook_events(processed_at) WHERE processed_at IS NULL;

-- USERS: dashboard users
CREATE TABLE users (
  id              SERIAL PRIMARY KEY,
  username        TEXT NOT NULL UNIQUE,
  password_hash   TEXT NOT NULL,
  email           TEXT,
  role            TEXT NOT NULL DEFAULT 'admin',  -- 'admin' | 'viewer'
  is_active       BOOLEAN NOT NULL DEFAULT true,
  last_login_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- SYSTEM_SETTINGS: dashboard-controlled runtime config
CREATE TABLE system_settings (
  key             TEXT PRIMARY KEY,
  value           JSONB NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by      TEXT
);

-- Seed defaults
INSERT INTO system_settings (key, value) VALUES
  ('dry_run', 'true'::jsonb),
  ('kill_switch_engaged', 'false'::jsonb),
  ('min_buyer_balance_cents', '0'::jsonb);

-- Trigger to keep updated_at fresh
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_vendors_updated BEFORE UPDATE ON vendors
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER trg_vendor_sources_updated BEFORE UPDATE ON vendor_sources
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER trg_fsm_updated BEFORE UPDATE ON filter_set_mappings
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER trg_bfs_updated BEFORE UPDATE ON buyer_filter_sets
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
