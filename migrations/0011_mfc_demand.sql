-- ============================================================================
-- 0011_mfc_demand.sql — the MFC ids members import that the spine does not know yet (IMPORT-FILL unit 1).
--
--   mfc_demand           one row per MFC item id some import asked for and the spine could not
--                        resolve. ANONYMOUS: no user, no import number, nothing that names who
--                        asked; two members asking for the same id make one row. The dispatch CLI
--                        (src/import/demand-dispatch.ts) sends each pending id to the scraper's
--                        ingest queue once and stamps it only after the scraper accepted it.
--                        state: pending (not sent yet) and dispatched (sent) are unit 1's;
--                        resolved and exhausted are reserved for the follow-up that closes rows and
--                        re-dispatches, so it needs no constraint swap.
--   import_demand_quota  per member and UTC day, how many NEW ids that member's imports added to
--                        mfc_demand (at most 500). Counts only, never ids. Rows older than
--                        yesterday are purged by the member's next import and by every dispatch run.
--
-- The id is held to the shape the dispatch URL takes (1 to 16 digits, no leading zero), narrower than
-- import_row_base's: an id off it is never recorded (src/import/demand.ts) and this CHECK is the
-- database's own wall. No transaction control here: scripts/migrate.sh owns the boundary (psql -1).
-- ============================================================================

CREATE TABLE mfc_demand (
  mfc_id              text COLLATE "C" NOT NULL CONSTRAINT mfc_demand_id_shape CHECK (mfc_id ~ '^[1-9][0-9]{0,15}$'),
  first_requested_at  timestamptz NOT NULL DEFAULT now(),
  last_requested_at   timestamptz NOT NULL DEFAULT now(),
  dispatched_at       timestamptz,
  dispatches          integer NOT NULL DEFAULT 0 CHECK (dispatches >= 0),
  state               text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'dispatched', 'resolved', 'exhausted')),
  PRIMARY KEY (mfc_id)
);

-- The dispatch run's pick: the oldest never-sent rows, and the count of those waiting over a day.
CREATE INDEX mfc_demand_undispatched_idx ON mfc_demand (first_requested_at, mfc_id) WHERE dispatches = 0;

CREATE TABLE import_demand_quota (
  user_id   uuid NOT NULL REFERENCES app_user(id),
  day       date NOT NULL,
  released  integer NOT NULL CHECK (released BETWEEN 0 AND 500),
  PRIMARY KEY (user_id, day)
);
