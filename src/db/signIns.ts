// The floor per account and the ended sign-ins (migration 0015), read once per authenticated request.
// What they mean is src/auth/signIn.ts's. The account id is not a foreign key: a token is judged before
// the account's first row in app_user exists.
import { MAX_REPORTS, type EndedBy, type SignInStore } from '../auth/signIn.js';
import type { SqlClient } from './devices.js';

export function createSignInStore(db: SqlClient): SignInStore {
  const store: SignInStore = {
    async read(accountId, authTime) {
      // Two primary-key probes in one statement, so a request waits for one round trip.
      const { rows } = await db.query<{ floor: string | null; by_call: boolean | null }>(
        `SELECT (SELECT not_before FROM sign_in_floor WHERE account_id = $1) AS floor,
                (SELECT by_call FROM sign_in_ended WHERE account_id = $1 AND auth_time = $2) AS by_call`,
        [accountId, authTime],
      );
      const { floor, by_call: byCall } = rows[0]!;
      const ended: EndedBy | undefined = byCall === null ? undefined : byCall ? 'call' : 'verdict';
      return { floor: Number(floor ?? 0), ended };
    },

    async raiseFloor(accountId, notBefore) {
      await db.query(
        `INSERT INTO sign_in_floor AS f (account_id, not_before) VALUES ($1, $2)
         ON CONFLICT (account_id) DO UPDATE SET not_before = excluded.not_before
          WHERE f.not_before < excluded.not_before`,
        [accountId, notBefore],
      );
    },

    async end(accountId, authTime, by) {
      await db.query(
        `INSERT INTO sign_in_ended AS e (account_id, auth_time, by_call) VALUES ($1, $2, $3)
         ON CONFLICT (account_id, auth_time) DO UPDATE SET by_call = true
          WHERE excluded.by_call AND NOT e.by_call`,
        [accountId, authTime, by === 'call'],
      );
    },

    async endEarlier(accountId, authTime, reportedBy) {
      // A row that is there already is no new one, so it never counts against the limit. Calls that arrive together
      // may each read the count before the others' rows: at most as many over it as the pool has connections.
      await db.query(
        `INSERT INTO sign_in_ended AS e (account_id, auth_time, by_call, reported_by)
         SELECT $1, $2, true, $3
          WHERE (SELECT count(*) FROM sign_in_ended WHERE account_id = $1 AND reported_by = $3) < $4
             OR EXISTS (SELECT 1 FROM sign_in_ended WHERE account_id = $1 AND auth_time = $2)
         ON CONFLICT (account_id, auth_time) DO UPDATE SET by_call = true
          WHERE NOT e.by_call`,
        [accountId, authTime, reportedBy, MAX_REPORTS],
      );
      return (await store.read(accountId, authTime)).ended === 'call';
    },
  };
  return store;
}
