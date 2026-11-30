ALTER TABLE users ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';

UPDATE users
SET preferences_json = json_object(
  'timeZone', timezone,
  'preferredLocale', preferred_locale
);

ALTER TABLE users DROP COLUMN timezone;
ALTER TABLE users DROP COLUMN preferred_locale;
