-- ============================================================================
-- 0013_mfc_known.sql — the MFC ids the coordinator has seen the spine resolve to a real head
-- (IMPORT-FILL U3-4).
--
--   mfc_known   one row per MFC item id N: head_id is the spine product R it resolved to when last
--               seen. Nothing else: no date, no instant, no user, no sequence. Written only for an id
--               whose placeholder ph(N) some member holds as a row base (src/import/known.ts), never
--               for an id a caller merely names; a row is rewritten only when the spine moves N to
--               another head, so a repeat writes no row version.
--
-- INV-K: before any device can hold card R for ph(N) (a GetProducts card whose requested_as names
-- ph(N)), mfc_known holds N -> R. GetProducts records it before it answers with that card and answers
-- ph(N) unresolved when the write fails; the import, an answer's lookup and the daily top-up record
-- the ids they resolve. So Push can map a late edit under R to ph(N) with no spine call, an answer
-- can be decided while the spine is down, and the top-up never looks a known id up again.
--
-- NO MEMBER: no column says who, or when. No writer records inside a transaction that writes a
-- member's row: the import, an answer's lookup and the top-up write mfc_known in a statement of its
-- own, before their transaction (a row's xmin would otherwise equal import_run's, which names the
-- member).
--
-- WHAT IS LEFT, a KNOWN LIMIT at the level of 0012's note on mfc_demand: a row's xmin is the
-- transaction that wrote it, and ids written by one statement share it; rows written together also
-- sit together on disk. So the table alone groups the ids one import, one top-up member or one
-- GetProducts call (up to 200 refs) recorded first: one member's ids, unnamed. No row names a member.
-- mfc_known must never be exported or granted on its own without dropping xmin and ordering rows by
-- mfc_id.
--
-- STALE R: the spine may merge R into another head later. A writer that sees N resolve elsewhere moves
-- head_id; until then a reader sees the old R (Push maps an edit under the new head only once a
-- device's GetProducts has recorded it).
--
-- LOCKS (PostgreSQL 17): CREATE TABLE and CREATE INDEX on the new table only; no existing table is
-- touched. No transaction control here: scripts/migrate.sh owns the boundary (psql -1).
-- ============================================================================

SET lock_timeout = '5s';

CREATE TABLE mfc_known (
  mfc_id   text COLLATE "C" NOT NULL CONSTRAINT mfc_known_id_shape CHECK (mfc_id ~ '^[1-9][0-9]{0,15}$'),
  head_id  uuid NOT NULL CONSTRAINT mfc_known_head_real CHECK (head_id::text NOT LIKE 'fc1d0001-%'),
  PRIMARY KEY (mfc_id)
);

-- Push's mapping: a late edit's head R -> the ids it is known for.
CREATE INDEX mfc_known_head_idx ON mfc_known (head_id);

RESET lock_timeout;
