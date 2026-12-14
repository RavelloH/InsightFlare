-- OAuth V2: intentionally invalidate legacy OAuth grants and pending requests.
-- Retain clients, instance configuration, users, sites, teams and API keys.
DROP TABLE oauth_login_requests;
DELETE FROM oauth_consents;
-- Legacy confidential registrations must re-register with a hardened secret.
-- Keep their records, and leave public client registrations unchanged.
UPDATE oauth_clients SET disabled=1 WHERE secret_hash IS NOT NULL;
DROP TABLE oauth_credentials;
DROP TABLE oauth_grant_sites;
DROP TABLE oauth_grants;

CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resource TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  access_mode TEXT NOT NULL CHECK(access_mode IN ('sites','teams','all')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  edit_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_used_at INTEGER,
  revoked_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_grants_expiry ON oauth_grants(expires_at);
CREATE INDEX oauth_grants_owner ON oauth_grants(user_id,client_id);
CREATE INDEX oauth_grants_client ON oauth_grants(client_id);

CREATE TABLE oauth_grant_sites (
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  PRIMARY KEY (grant_id,site_id)
);
CREATE INDEX oauth_sites_site ON oauth_grant_sites(site_id);
CREATE INDEX oauth_sites_team ON oauth_grant_sites(team_id);

CREATE TABLE oauth_grant_teams (
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  PRIMARY KEY (grant_id,team_id)
);
CREATE INDEX oauth_grant_teams_team ON oauth_grant_teams(team_id);

CREATE TABLE oauth_credentials (
  hash TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('code','refresh','access')),
  challenge TEXT,
  issued_scope TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_by TEXT UNIQUE,
  expires_at INTEGER NOT NULL,
  purge_at INTEGER NOT NULL,
  CHECK((kind='code')=(challenge IS NOT NULL))
);
CREATE INDEX oauth_credentials_grant ON oauth_credentials(grant_id);
CREATE INDEX oauth_credentials_expiry ON oauth_credentials(purge_at);
