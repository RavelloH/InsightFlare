ALTER TABLE users ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';

UPDATE users
SET preferences_json = json_object(
  'timeZone', timezone,
  'preferredLocale', preferred_locale
);

-- Keep legacy workers compatible during rolling upgrades. New workers write
-- both representations in one statement; these triggers only repair old writes.
CREATE TRIGGER IF NOT EXISTS trg_users_preferences_legacy_insert
AFTER INSERT ON users
WHEN (NEW.timezone <> '' OR NEW.preferred_locale <> '')
  AND (json_extract(NEW.preferences_json, '$.timeZone') IS NOT NEW.timezone
    OR json_extract(NEW.preferences_json, '$.preferredLocale') IS NOT NEW.preferred_locale)
BEGIN
  UPDATE users
  SET preferences_json = json_set(NEW.preferences_json,
    '$.timeZone', NEW.timezone, '$.preferredLocale', NEW.preferred_locale)
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_users_preferences_legacy_update
AFTER UPDATE OF timezone, preferred_locale ON users
WHEN (NEW.timezone IS NOT OLD.timezone OR NEW.preferred_locale IS NOT OLD.preferred_locale)
  AND (json_extract(NEW.preferences_json, '$.timeZone') IS NOT NEW.timezone
    OR json_extract(NEW.preferences_json, '$.preferredLocale') IS NOT NEW.preferred_locale)
BEGIN
  UPDATE users
  SET preferences_json = json_set(NEW.preferences_json,
    '$.timeZone', NEW.timezone, '$.preferredLocale', NEW.preferred_locale)
  WHERE id = NEW.id;
END;
