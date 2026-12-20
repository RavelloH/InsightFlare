-- Isolated research migration; reserve a new migration number before integrating.
-- A keyed proof of an already authorized original fact; never its raw payload.
-- Existing rows remain NULL. No historical rewrite, new table or index.
ALTER TABLE events ADD COLUMN ordinary_replay_proof BLOB
  CHECK (ordinary_replay_proof IS NULL OR
    (typeof(ordinary_replay_proof) = 'blob' AND length(ordinary_replay_proof) = 32));
