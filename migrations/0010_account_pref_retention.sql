-- ============================================================================
-- 0010_account_pref_retention.sql — the account preferences keep only their latest value
-- (fc-api-contract 0.9.0, sync.proto rule 6 RETENTION).
--
-- For pref/theme, pref/case and pref/recents the server keeps no history: when an event of one of
-- these keys is replaced (an event with a greater version is applied to the key), the replaced
-- event becomes a tombstone at its own version with an empty payload, IN PLACE. It keeps its seq
-- and its opens_txn, so no cursor and no commit_cursor moves (rule 7), and every replay still ends
-- at the latest value. A DELETE erases the stored value the same way and keeps its own tombstone.
-- This is the one exception to the soft-delete rule: nothing else is erased, no event leaves the
-- feed, and the photo pick (photo/{head}/pick) keeps its history like every other facet.
--
-- The application role still holds no UPDATE on feed_event (0003). It erases through
-- erase_replaced_account_pref, which runs as the function's owner (the migrator, who owns the
-- table) and empties one event only when it is a live value of one of those three keys, of that
-- user, below the event facet_state holds for the key now: a REPLACED value. It can never erase the
-- value in force, any other key's event, or another user's. src/sync/store.ts applyEvent reads the
-- seq of the value it is about to replace, writes the new event, then calls this, all in the Push
-- transaction under the user's lock.
--
-- Both lookups are primary-key probes (feed_event by seq, facet_state by user and key), so the cost
-- is the same however long the key's history is. A version that walked the feed back from the
-- current event let the planner pick a backward scan of feed_event_pkey or feed_event_user_seq_idx
-- over the user's other events (measured 98 and 138 buffers past 2,000 notes); naming the seq
-- removes the choice. The update touches op and payload only, columns no index reads, so it is HOT.
--
-- No transaction control here: scripts/migrate.sh owns the boundary (psql -1).
-- ============================================================================

CREATE FUNCTION erase_replaced_account_pref(p_user uuid, p_key text, p_seq bigint) RETURNS integer
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH erased AS (
    UPDATE public.feed_event e
       SET op = 'delete', payload = ''
     WHERE e.seq = p_seq
       AND e.user_id = p_user
       AND e.facet_key = p_key
       AND e.facet_key IN ('pref/theme', 'pref/case', 'pref/recents')
       AND e.op = 'upsert'
       AND e.seq < (SELECT s.seq FROM public.facet_state s WHERE s.user_id = p_user AND s.facet_key = p_key)
    RETURNING 1
  )
  SELECT count(*)::integer FROM erased
$fn$;

COMMENT ON FUNCTION erase_replaced_account_pref(uuid, text, bigint) IS
  'sync.proto rule 6 RETENTION: empty a replaced pref/theme, pref/case or pref/recents value of one user, in place.';

-- A SECURITY DEFINER function is executable by PUBLIC unless revoked: only the application may call it.
REVOKE ALL ON FUNCTION erase_replaced_account_pref(uuid, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erase_replaced_account_pref(uuid, text, bigint) TO coordinator;
