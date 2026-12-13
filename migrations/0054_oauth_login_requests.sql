-- Anonymous, browser-bound authorization requests awaiting an existing session.
CREATE TABLE oauth_login_requests (
  hash TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  request_params TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_login_expiry ON oauth_login_requests(expires_at);
CREATE INDEX oauth_login_client ON oauth_login_requests(client_id);
