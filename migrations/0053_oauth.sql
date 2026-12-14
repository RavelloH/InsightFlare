CREATE TABLE oauth_clients (
 id TEXT PRIMARY KEY NOT NULL,
 name TEXT NOT NULL,
 redirects TEXT NOT NULL CHECK(json_valid(redirects)),
 secret_hash TEXT,
 application_type TEXT CHECK(application_type IN ('web','native')),
 allowed_scope TEXT NOT NULL DEFAULT 'analytics:read',
 allow_refresh INTEGER NOT NULL DEFAULT 1 CHECK(allow_refresh IN (0,1)),
 registration TEXT NOT NULL CHECK(registration IN ('manual','dynamic')),
 disabled INTEGER NOT NULL DEFAULT 0,
 expires_at INTEGER NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX oauth_clients_expiry ON oauth_clients(expires_at);

CREATE TABLE oauth_consents (
 hash TEXT PRIMARY KEY NOT NULL,
 client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 session_hash TEXT NOT NULL,
 request_json TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 decision_id TEXT UNIQUE
);
CREATE INDEX oauth_consents_expiry ON oauth_consents(expires_at);
CREATE INDEX oauth_consents_client ON oauth_consents(client_id);
CREATE INDEX oauth_consents_user ON oauth_consents(user_id);

CREATE TABLE oauth_grants (
 id TEXT PRIMARY KEY NOT NULL,
 client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL,
 team_id TEXT NOT NULL,
 resource TEXT NOT NULL,
 redirect_uri TEXT NOT NULL,
 scope TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 1,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 last_used_at INTEGER,
 revoked_at INTEGER,
 expires_at INTEGER NOT NULL,
 FOREIGN KEY(team_id,user_id) REFERENCES team_members(team_id,user_id) ON DELETE CASCADE
);
CREATE INDEX oauth_grants_expiry ON oauth_grants(expires_at);
CREATE INDEX oauth_grants_owner ON oauth_grants(user_id,client_id);
CREATE INDEX oauth_grants_client ON oauth_grants(client_id);
CREATE INDEX oauth_grants_member ON oauth_grants(team_id,user_id);

CREATE TABLE oauth_grant_sites (
 grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
 site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
 PRIMARY KEY(grant_id,site_id)
);
CREATE INDEX oauth_sites_site ON oauth_grant_sites(site_id);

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
CREATE TABLE oauth_limits (
 bucket TEXT PRIMARY KEY NOT NULL,
 hits INTEGER NOT NULL,
 expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_limits_expiry ON oauth_limits(expires_at);
