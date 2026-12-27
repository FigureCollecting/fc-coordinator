-- ============================================================================
-- 0015_sign_in_end.sql - which sign-ins of an account have ended (src/auth/signIn.ts).
--
--   sign_in_floor   one row per account: every sign-in before this second has ended.
--                   It only moves forward (src/db/signIns.ts).
--   sign_in_ended   one row per ended sign-in, named by the second the person signed
--                   in (the token's auth_time). by_call: the app's sign-out said so;
--                   false: the sign-in server's verdict did.
--
-- TWO NEW TABLES AND NOTHING ELSE: no lock on a table that exists, no rewrite, and
-- the version before runs on beside them, since it names neither.
--
-- NO FOREIGN KEY to app_user, on purpose: a token is judged before the account's
-- first app_user row exists, and a key would take a lock on app_user here.
--
-- Whole seconds as bigint, the unit of the token's own claims: compared, never shown.
--
-- NOTHING IS PURGED: ended means ended for good, and no date is kept here after
-- which that could be forgotten. A row is small, one per sign-out. The app may
-- delete from neither table, and of an ended sign-in it may change only by_call.
-- ============================================================================

CREATE TABLE sign_in_floor (
  account_id  uuid PRIMARY KEY,
  not_before  bigint NOT NULL CONSTRAINT sign_in_floor_not_before_second CHECK (not_before >= 0)
);

CREATE TABLE sign_in_ended (
  account_id  uuid NOT NULL,
  auth_time   bigint NOT NULL CONSTRAINT sign_in_ended_auth_time_second CHECK (auth_time >= 0),
  by_call     boolean NOT NULL,
  reported_by bigint,  -- the auth_time of the later sign-in that reported it, null otherwise: 20 rows each at most
  ended_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, auth_time)
);

REVOKE DELETE ON sign_in_floor FROM coordinator;
REVOKE UPDATE, DELETE ON sign_in_ended FROM coordinator;
GRANT UPDATE (by_call) ON sign_in_ended TO coordinator;
