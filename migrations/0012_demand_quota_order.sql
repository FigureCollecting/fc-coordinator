-- ============================================================================
-- 0012_demand_quota_order.sql — a higher member quota and the Owned, Ordered, Wished fetch order
-- (IMPORT-FILL U3-1).
--
--   import_demand_quota.released   the CHECK becomes 0 to 20,000 (PLACEHOLDER_BUDGET.perMember, the
--                                  most placeholders a member can hold), so the daily quota is a
--                                  setting (DEMAND_DAILY_QUOTA, default 2,000), never a migration.
--   mfc_demand.priority            the status class of the id: 0 Owned, 1 Ordered, 2 Wished, the
--                                  LEAST over every member who asked for it. Constant default 0: no
--                                  table rewrite, and a row an older pod inserts reads as Owned.
--   mfc_demand_pick_idx            the dispatch pick: pending rows by first_requested_on + 2 *
--                                  priority, then id. An Owned id of day D ties a Wished id of day
--                                  D - 4, so Wished waits behind newer Owned and Ordered ids but
--                                  never starves. mfc_demand_undispatched_idx stays until a cleanup.
--
-- WHAT IT ADDS TO 0011's k-anonymity by day: the status class of an id, and nothing else. No member,
-- no instant, no sequence (a sequence would chain one member's ids together). On a day when one
-- member alone recorded new ids, the rows first asked for that day were already theirs to anyone who
-- knows who imported that day; now they also say which of those the member owns, ordered or wished.
-- When a few members recorded ids the same day, a class one of them holds and the others do not can
-- split that day's crowd. The table carries no member column, but it does not protect against a reader of
-- the whole database (import_row_base and import_run name a member's ids outright, and a row's xmin equals
-- the asking import's transaction): mfc_demand must never be exported or granted on its own without
-- dropping xmin.
--
-- LOCKS (PostgreSQL 17): each ALTER TABLE takes ACCESS EXCLUSIVE on its table until the runner's
-- transaction commits (psql -1). Neither rewrites a table: the CHECKs are checked by one scan of
-- small tables (import_demand_quota holds today and yesterday; mfc_demand is ids waiting or sent).
-- CREATE INDEX takes SHARE on mfc_demand, already held under the ACCESS EXCLUSIVE. ORDER:
-- import_demand_quota first, then mfc_demand, the order recordDemand (src/import/demand.ts) and the
-- dispatch run touch them, so a waiting import cannot deadlock with this file. lock_timeout 5 s: a
-- lock not granted in time fails the file whole (nothing kept, no ledger row), and the re-run retries.
-- No transaction control here: scripts/migrate.sh owns the boundary (psql -1).
-- ============================================================================

SET lock_timeout = '5s';

ALTER TABLE import_demand_quota
  DROP CONSTRAINT import_demand_quota_released_check,
  ADD CONSTRAINT import_demand_quota_released_check CHECK (released BETWEEN 0 AND 20000);

ALTER TABLE mfc_demand
  ADD COLUMN priority smallint NOT NULL DEFAULT 0 CONSTRAINT mfc_demand_priority_class CHECK (priority BETWEEN 0 AND 2);

CREATE INDEX mfc_demand_pick_idx ON mfc_demand ((first_requested_on + 2 * priority), mfc_id) WHERE state = 'pending';

RESET lock_timeout;
