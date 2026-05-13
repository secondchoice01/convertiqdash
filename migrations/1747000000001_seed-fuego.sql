-- Seed initial Fuego vendor configuration based on user-supplied mapping

INSERT INTO vendors (code, display_name, adapter, portal_url, enabled)
VALUES ('fuego', 'Fuego Leads', 'fuego', 'https://fuegoleads.leadportal.com', true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO vendor_sources (
  vendor_id,
  portal_source_name,
  boberdoo_source_name,
  boberdoo_source_id,
  internal_name,
  enabled
) VALUES (
  (SELECT id FROM vendors WHERE code = 'fuego'),
  'Dozer Health - Shared Health Leads',
  'Fuego_Shared_DIRECTPOST',
  469,
  'Fire Shared (Fuego)',
  true
) ON CONFLICT (vendor_id, portal_source_name) DO NOTHING;

INSERT INTO filter_set_mappings (filter_set_label, vendor_source_id, enabled)
VALUES (
  'Fire Shared',
  (SELECT vs.id
     FROM vendor_sources vs
     JOIN vendors v ON v.id = vs.vendor_id
    WHERE v.code = 'fuego' AND vs.portal_source_name = 'Dozer Health - Shared Health Leads'),
  true
) ON CONFLICT (filter_set_label, vendor_source_id) DO NOTHING;
