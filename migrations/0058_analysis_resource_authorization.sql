-- Existing OAuth grants cannot silently gain private reads or deletion rights.
-- Affected clients must obtain fresh consent under the revised scope contract.
UPDATE oauth_grants
SET revoked_at=unixepoch()
WHERE revoked_at IS NULL AND (
  instr(' ' || scope || ' ', ' analysis:read ') > 0
  OR instr(' ' || scope || ' ', ' analysis:write ') > 0
  OR instr(' ' || scope || ' ', ' analysis:delete ') > 0
  OR (instr(' ' || scope || ' ', ' event_schema:read ') > 0
      AND instr(' ' || scope || ' ', ' analytics_detail:read ') > 0)
  OR resource NOT LIKE '%/mcp'
);

-- Keep manual registration ceilings; never promote a delete-only grant to write.
UPDATE oauth_clients
SET allowed_scope=trim(replace(' ' || allowed_scope || ' ', ' analysis:delete ', ' '))
WHERE instr(' ' || allowed_scope || ' ', ' analysis:delete ') > 0;

-- Pending consent pages displayed the previous permission semantics.
DELETE FROM oauth_consents;

-- A successful hard-delete resource creation must never be replayed after deletion.
CREATE TABLE mcp_resource_create_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  site_id TEXT REFERENCES sites(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('saved_filter','annotation','dashboard')),
  payload_hash TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK ((kind='dashboard' AND site_id IS NULL) OR (kind<>'dashboard' AND site_id IS NOT NULL))
);
CREATE INDEX mcp_resource_receipts_grant ON mcp_resource_create_receipts(grant_id);
CREATE INDEX mcp_resource_receipts_site ON mcp_resource_create_receipts(site_id);
