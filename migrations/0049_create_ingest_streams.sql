-- Private LogDO commit credential. Business tables and read paths are unchanged.
CREATE TABLE ingest_streams (
  site_pk INTEGER PRIMARY KEY REFERENCES site_identities(site_pk) ON DELETE CASCADE,
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  to_seq INTEGER NOT NULL CHECK (to_seq >= 0)
);
