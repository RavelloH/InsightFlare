ALTER TABLE oauth_clients ADD COLUMN cimd_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE oauth_clients ADD COLUMN cimd_binding TEXT;
