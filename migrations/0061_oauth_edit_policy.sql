-- Existing grants start with their current (possibly reduced) selection.
-- A first edit freezes that resource ceiling without scanning historical tokens.
ALTER TABLE oauth_grants ADD COLUMN edit_policy_json TEXT;

CREATE INDEX oauth_credentials_current
  ON oauth_credentials(grant_id,version,kind,expires_at DESC)
  WHERE consumed_by IS NULL;
