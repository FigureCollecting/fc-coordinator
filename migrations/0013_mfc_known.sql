-- ============================================================================
-- 0013_mfc_known.sql — the MFC ids the coordinator has seen the spine resolve to a real head
-- (IMPORT-FILL U3-4).
--
--   mfc_known   one row per MFC item id N: head_id is the spine product R it resolved to when last
--               seen. Nothing else: no date, no instant, no user, no sequence. Written only for an id
--               whose placeholder ph(N) some member holds as a row base (src/import/known.ts), never
--               for an id a caller merely names. Only a new id or a moved head is written: a repeat
--               writes no row version and takes no row lock (src/import/known.ts). head_id is never of
--               the placeholder FORMAT, the same pattern as src/import/placeholder.ts PH_FORMAT (a
--               spine product id is a v4 uuid and never matches it).
--
-- INV-K: before any device can hold card R for ph(N) (a GetProducts card whose requested_as names
-- ph(N)), mfc_known holds N -> R. GetProducts records it before it answers with that card and answers
-- ph(N) unresolved when the write fails; the import (rechecked under its lock), an answer's lookup and
-- the daily top-up record the ids they resolve. So Push can map a late edit under R to ph(N) with no
-- spine call, an answer can be decided while the spine is down, and the top-up never looks a known id
-- up again.
--
-- ONE HEAD PER ID: INV-K holds for the head last recorded. When the spine moves N from R1 to R2 and a
-- later ask records R2, a device still holding card R1 for ph(N) is no longer mapped: its late copy
-- under R1 is placed by time (LWW), as before this unit. An answer with the spine up groups the known
-- head AND the spine's current one; with the spine down, the known head alone.
--
-- NO MEMBER: no column says who, or when. No writer records inside a transaction that writes a
-- member's row: the import, an answer's lookup and the top-up write mfc_known in a statement of its
-- own, before their transaction. That avoids an EQUAL xid only: the pre-write's xid sits next to the
-- member's transaction (often exactly one below import_run's xmin, or the Push's receipt), so anyone who
-- can read mfc_known's system columns next to import_run joins them.
--
-- WHAT IS LEFT, a KNOWN LIMIT at the level of 0012's note on mfc_demand: a row's xmin is the
-- transaction that wrote it, ids written by one statement share it, and rows written together sit
-- together on disk; xids adjacent to a member's transactions link back to that member (above). So the
-- table alone groups the ids one import, one top-up member or one GetProducts call (up to 200 refs)
-- recorded first: one member's ids. No row names a member. The rule: mfc_known is never exported or
-- granted on its own, and never with its system columns (xmin, xmax, ctid).
--
-- LOCKS (PostgreSQL 17): CREATE TABLE and CREATE INDEX on the new table only; no existing table is
-- touched. No transaction control here: scripts/migrate.sh owns the boundary (psql -1).
-- ============================================================================

SET lock_timeout = '5s';

CREATE TABLE mfc_known (
  mfc_id   text COLLATE "C" NOT NULL CONSTRAINT mfc_known_id_shape CHECK (mfc_id ~ '^[1-9][0-9]{0,15}$'),
  head_id  uuid NOT NULL CONSTRAINT mfc_known_head_real
             CHECK (head_id::text !~ '^fc1d0001-([0-9a-f]{4})-8([0-9a-f]{3})-8([0-9a-f]{3})-00000000([0-9a-f]{4})$'),
  PRIMARY KEY (mfc_id)
);

-- Push's mapping: a late edit's head R -> the ids it is known for.
CREATE INDEX mfc_known_head_idx ON mfc_known (head_id);

RESET lock_timeout;
