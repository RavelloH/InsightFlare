ALTER TABLE oauth_grants ADD COLUMN dynamic_team INTEGER NOT NULL DEFAULT 0 CHECK(dynamic_team IN (0,1));
