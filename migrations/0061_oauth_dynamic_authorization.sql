-- Existing credentials retain legacy authorization until the owner confirms an edit.
ALTER TABLE oauth_grants ADD COLUMN authorization_model TEXT NOT NULL DEFAULT 'legacy' CHECK(authorization_model IN ('legacy','dynamic'));

-- Explicit credential downscoping is independent of the grant's current business permissions.
ALTER TABLE oauth_credentials ADD COLUMN permission_ceiling TEXT;
