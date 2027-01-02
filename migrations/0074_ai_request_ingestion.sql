CREATE TABLE ai_request_server_sites (
  site_pk INTEGER PRIMARY KEY REFERENCES site_identities(site_pk),
  site_id TEXT NOT NULL UNIQUE REFERENCES sites(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  reset_at_ms INTEGER NOT NULL DEFAULT 0,
  recover_after INTEGER
);

CREATE INDEX idx_ai_request_recovery ON ai_request_server_sites(recover_after)
  WHERE recover_after IS NOT NULL;

-- Cleanup jobs survive deletion of a site and address its retired generation.
CREATE TABLE ai_request_buffer_cleanup (
  site_pk INTEGER NOT NULL REFERENCES site_identities(site_pk),
  generation INTEGER NOT NULL CHECK (generation > 0),
  retry_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_pk, generation)
);

CREATE INDEX idx_ai_request_cleanup_due ON ai_request_buffer_cleanup(retry_at);

CREATE TABLE ai_request_server_hour_issues (
  site_pk INTEGER NOT NULL REFERENCES ai_request_server_sites(site_pk) ON DELETE CASCADE,
  hour_bucket INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  issue TEXT NOT NULL CHECK (issue = 'batch_conflict'),
  recorded_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_pk, hour_bucket)
);

CREATE TABLE ai_request_hostnames (
  id INTEGER PRIMARY KEY,
  site_pk INTEGER NOT NULL REFERENCES ai_request_server_sites(site_pk) ON DELETE CASCADE,
  hostname TEXT NOT NULL,
  UNIQUE(site_pk, hostname),
  UNIQUE(site_pk, id)
);

CREATE TABLE ai_request_server_batches (
  site_pk INTEGER NOT NULL REFERENCES ai_request_server_sites(site_pk) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL,
  hour_bucket INTEGER NOT NULL,
  digest TEXT NOT NULL,
  block_count INTEGER NOT NULL CHECK (block_count > 0),
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  published_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (site_pk, batch_id)
);

CREATE TABLE ai_requests_hourly (
  site_pk INTEGER NOT NULL,
  hour_bucket INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source = 'server'),
  hostname_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  block_id INTEGER NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  client_id INTEGER NOT NULL,
  verification INTEGER NOT NULL,
  status INTEGER NOT NULL CHECK (status BETWEEN 100 AND 599),
  method INTEGER NOT NULL,
  content_type INTEGER NOT NULL,
  cache_status INTEGER NOT NULL,
  path_prefix TEXT NOT NULL,
  path_min TEXT,
  path_max TEXT,
  paths_json TEXT,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  response_bytes_sum INTEGER NOT NULL CHECK (response_bytes_sum >= 0),
  response_bytes_count INTEGER NOT NULL CHECK (response_bytes_count BETWEEN 0 AND request_count),
  duration_ms_sum INTEGER NOT NULL CHECK (duration_ms_sum >= 0),
  duration_ms_count INTEGER NOT NULL CHECK (duration_ms_count BETWEEN 0 AND request_count),
  UNIQUE (site_pk, hour_bucket, source, hostname_id, batch_id, block_id),
  FOREIGN KEY (site_pk, hostname_id) REFERENCES ai_request_hostnames(site_pk, id) ON DELETE CASCADE,
  FOREIGN KEY (site_pk, batch_id) REFERENCES ai_request_server_batches(site_pk, batch_id) ON DELETE CASCADE,
  CHECK ((path_min IS NULL) = (path_max IS NULL))
);
