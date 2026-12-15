-- Site metadata uses a monotonic revision; tracking settings remain in KV.
ALTER TABLE sites ADD COLUMN site_version INTEGER NOT NULL DEFAULT 1 CHECK(site_version > 0);

-- Widen the existing receipt table without changing historical receipt IDs.
CREATE TABLE mcp_resource_create_receipts_next (
  id TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT REFERENCES oauth_grants(id) ON DELETE CASCADE,
  api_key_id TEXT REFERENCES api_keys(id) ON DELETE CASCADE,
  site_id TEXT REFERENCES sites(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('saved_filter','annotation','dashboard','site','goal','funnel')),
  payload_hash TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('pending','ready')),
  CHECK ((grant_id IS NOT NULL AND api_key_id IS NULL) OR (grant_id IS NULL AND api_key_id IS NOT NULL)),
  CHECK ((kind IN ('dashboard','site') AND site_id IS NULL) OR
         (kind IN ('saved_filter','annotation','goal','funnel') AND site_id IS NOT NULL))
);
INSERT INTO mcp_resource_create_receipts_next(id,grant_id,site_id,kind,payload_hash,resource_id,created_at)
SELECT id,grant_id,site_id,kind,payload_hash,resource_id,created_at
FROM mcp_resource_create_receipts;
DROP TABLE mcp_resource_create_receipts;
ALTER TABLE mcp_resource_create_receipts_next RENAME TO mcp_resource_create_receipts;
CREATE INDEX mcp_resource_receipts_grant ON mcp_resource_create_receipts(grant_id);
CREATE INDEX mcp_resource_receipts_site ON mcp_resource_create_receipts(site_id);
CREATE INDEX mcp_resource_receipts_api_key ON mcp_resource_create_receipts(api_key_id);
