// import.proto ITEMS AND ANSWERS, in Push. The user answers an item by writing res/mfc/{S}
// through Push, naming the item, its rev and a choice. An answer is accepted only while that item
// of S is pending with that rev and the choice is one the item allows; otherwise it is STALE, with
// `current`, and nothing is written. An accepted answer is applied in the Push's own transaction:
// the res facet, the answer's writes (each minted above the facet's current version, displayed at
// the answer's own time) and the item's tombstone.
//
//   figure item  keep: what the rev found MFC alone changed is applied where it is still MFC's
//                alone; take: MFC's side made true on the copies MFC tracks, the user's own live
//                copies left as they are but counted toward MFC's Count of their kind, never
//                toward a removal; per_copy: keep's part, then the listed statuses and the side
//                named per disputed field. Then the bases REALIGN to MFC's side. A keep or
//                per_copy on a rev that found the counts disputed or changed by MFC alone is a
//                KNOWING KEEP of each copy MATERIALIZE would remove for MFC's unmatched
//                transitions to out that the answer leaves live.
//   change entry undo: each facet the import wrote back to its value before, while every write
//                still holds what the import wrote (else STALE); a copy it removed that the undo
//                restores is a knowing keep. Moves no base. dismiss: the entry goes.
//
// Not built yet: held-edit cards and align-MFC entries (an answer naming one is STALE) and the
// acknowledgement a keep or an undo records.
import { canonicalVersion, SERVER_DEVICE_ID } from '@figurecollecting/fc-api-contract';
import { applyEvent, readFacet, serverNow, type Facet, type FeedTransaction, type SqlClient } from '../sync/store.js';
import { decide, emptyEffect, finalKinds, keepEffect, keptByAnswer, keptEndedByRealign, KINDS, lackedRows, mergeEffects, mfcField, realign, takeEffect, View, type Effect } from './figure.js';
import { importOccId } from './occ.js';
import type { SpineCatalog } from '../connect/catalog.js';
import { knownHeads, recordKnown } from './known.js';
import { errorCause } from '../platform/errorCause.js';
import { aliasState, phOf } from './alias.js';
import { ph, unph } from './placeholder.js';
import { resolveMfcIds } from './resolve.js';
import { CHANGE_ITEM_PREFIX, FIGURE_ITEM_PREFIX, rowsOfSide, type ImportState, type KeptCopy, type Row } from './plan.js';
import type { Field, Kind } from './rows.js';
import type { HoldPolicy } from '../sync/service.js';
import { createLatePolicy } from './holds.js';
import { keptEndedBy, type FrameBefore } from './replay.js';
import { lastSettled, pendingReview, readFigureState, saveBases, saveKept } from './store.js';
import { writeVersion } from './version.js';
import { render, type Listed, type Shown, type Write } from './writes.js';

interface Answer {
  item: 'figure' | 'held' | 'change' | 'align';
  rev: string;
  choice: 'keep' | 'take' | 'per_copy' | 'undo' | 'dismiss';
  copies?: { occ: string; status: Kind | 'former' | 'removed' }[];
  fields?: Partial<Record<Field, 'app' | 'mfc'>>;
  edited_at: string;
  tz: string;
}

export interface ImportHooks {
  /**
   * An upsert of res/mfc/{S}: accepted and applied, or STALE, in the Push transaction under the
   * user lock. Undefined for any other edit, which the Push places by LWW.
   */
  answer(tx: SqlClient, userId: string, edit: Facet, feed: FeedTransaction, live?: LiveGroups): Promise<{ applied: boolean; current: Facet | undefined } | undefined>;
  /**
   * Before the Push takes the user's lock: for each figure S a res/mfc/{S} key of the Push answers, the
   * heads its placeholders have NOW (./alias.ts): mfc_known first, one spine lookup for the rest. The
   * spine unavailable: mfc_known alone (./known.ts INV-K). Throws only on a database fault.
   */
  prepare(db: SqlClient, userId: string, facetKeys: readonly string[]): Promise<LiveGroups>;
  /** After a Push's edits are applied: a knowing keep the user's own edit ends (the copy left its kind or figure). */
  applied(tx: SqlClient, userId: string, edits: readonly Facet[]): Promise<void>;
  /** StatusResponse.pending_review. */
  pendingReview(db: SqlClient, userId: string): Promise<bigint>;
  /** HELD and the replay of a late edit (./holds.ts), with the import's own key. */
  late: HoldPolicy;
}

/**
 * By answered figure S: S's other heads now (each placeholder of S's figure and the head its id is
 * known or resolved to). A figure that touches no placeholder is absent: no lookup.
 */
export type LiveGroups = ReadonlyMap<string, readonly string[]>;

const ANSWER_KEY = /^res\/mfc\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** Whether every write a change entry lists still holds what the import wrote. */
function stillHolds(v: View, S: string, done: Listed): boolean {
  for (const c of done.copies) {
    const copy = v.copies.get(c.occ);
    if (copy === undefined) return false;
    if ((copy.status ?? 'removed') !== c.status) return false;
    if (c.head_id !== undefined && copy.head !== c.head_id) return false;
    if (c.collection !== undefined && copy.collection !== c.collection) return false;
  }
  return done.fields.every((f) => v.field(S, f.field) === (f[f.field] ?? null));
}

/** The writes of a listed set of copy and field values (a change entry's undo). */
function listedWrites(listed: Listed, shown: Shown): Write[] {
  const writes: Write[] = [];
  const upsert = (facetKey: string, body: object) => writes.push({ facetKey, op: 'upsert', payload: JSON.stringify({ ...body, ...shown }) });
  for (const c of listed.copies) {
    if (c.collection !== undefined) upsert(`occ/${c.occ}/collection`, { collection: c.collection });
    if (c.status === 'removed') writes.push({ facetKey: `occ/${c.occ}/status`, op: 'delete', payload: '' });
    else upsert(`occ/${c.occ}/status`, { status: c.status });
  }
  for (const f of listed.fields) {
    const value = f[f.field];
    if (value === undefined) writes.push({ facetKey: `uf/${f.head_id}/${f.field}`, op: 'delete', payload: '' });
    else upsert(`uf/${f.head_id}/${f.field}`, { [f.field]: value });
  }
  return writes;
}

const isKind = (s: string | undefined): s is Kind => (KINDS as readonly (string | undefined)[]).includes(s);

/** Where an answer's known-ids write failure is logged: its cause only (../platform/errorCause.ts). */
export type AnswersLog = (level: 'warn', fields: Record<string, unknown>, message: string) => void;

export function createImportHooks(
  occIdKey: Uint8Array | null,
  spineRead: SpineCatalog | null = null,
  now: () => Date = () => new Date(),
  log: AnswersLog = () => {},
): ImportHooks {
  return {
    async prepare(db, userId, facetKeys) {
      const out = new Map<string, readonly string[]>();
      const figures = new Set(facetKeys.flatMap((k) => ANSWER_KEY.exec(k)?.slice(1, 2) ?? []));
      const phIdsOf = new Map<string, Set<string>>();
      for (const S of figures) {
        // The ids of S's placeholders: S itself, a placeholder its import grouped with it, and each row
        // of S whose placeholder the member holds a copy or a figure value under.
        const ids = new Set([...(await sideIdsOf(db, userId, S)), ...(await rowIdsOf(db, userId, S))]);
        const phIds = new Set<string>();
        for (const hd of [S, ...((await lastFrame(db, userId, S))?.alias ?? [])]) {
          const id = unph(hd);
          if (id !== null) phIds.add(id);
        }
        for (const p of await heldOf(db, userId, [...ids].filter((id) => !phIds.has(id)).flatMap((id) => phOf(id) ?? []))) phIds.add(unph(p)!);
        if (phIds.size > 0) phIdsOf.set(S, phIds);
      }
      if (phIdsOf.size === 0) return out;
      // Each placeholder's group: ph(N), the head mfc_known names (./known.ts) and the head the spine names
      // NOW (CHAL1 S1: a known head the spine has since moved is not enough), with ONE lookup for every id
      // of the Push (200 ids a spine call, CHAL2 S-b). The spine down: what the coordinator knows alone
      // (CHAL2 S-a); by INV-K no device holds R for a ph(N) mfc_known lacks.
      const all = [...new Set([...phIdsOf.values()].flatMap((s) => [...s]))];
      const known = await knownHeads(db, all);
      let fresh = new Map<string, string>();
      try {
        fresh = await resolveMfcIds(spineRead, all, now().toISOString());
      } catch {
        // Unavailable: decided from mfc_known.
      }
      // What the lookup learned is kept for the member's own placeholders; a failed write changes no
      // answer, and is logged by its cause only (CHAL1 N7).
      await recordKnown(db, userId, fresh).catch((err: unknown) => log('warn', { event: 'answers.known_failed', ...errorCause(err) }, 'answer lookup could not record known ids'));
      for (const [S, phIds] of phIdsOf) {
        const heads = [...phIds].flatMap((id) => [ph('mfc', id), ...[known.get(id), fresh.get(id)].filter((hd): hd is string => hd !== undefined)]);
        out.set(S, [...new Set(heads)].filter((hd) => hd !== S));
      }
      return out;
    },

    async answer(tx, userId, edit, feed, live) {
      const m = ANSWER_KEY.exec(edit.facetKey);
      if (m === null || edit.op !== 'upsert') return undefined;
      const S = m[1]!;
      const stale = async () => ({ applied: false, current: await readFacet(tx, userId, edit.facetKey) });
      // Every pushed res payload has passed res-answer.schema.json.
      const ans = JSON.parse(edit.payload) as Answer;
      // Without the import key no import ran here, and a take could not name a copy it creates.
      if (occIdKey === null) return stale();
      const occId = (mfcId: string, ordinal: number) => importOccId(occIdKey, userId, mfcId, ordinal);

      // A placeholder's figure is answered whole (./alias.ts): the heads the import that decided it
      // grouped (its frame), and the heads its placeholders have now (`live`, asked before the lock).
      const fresh = live?.get(S);
      const sideIds = await sideIdsOf(tx, userId, S);
      const frame = await lastFrame(tx, userId, S);
      const members = [...new Set([...(frame?.alias ?? []), ...(fresh ?? [])])];
      const parts = [await readFigureState(tx, userId, S, [...sideIds, ...(await rowIdsOf(tx, userId, S))])];
      for (const hd of members) parts.push(await readFigureState(tx, userId, hd, await rowIdsOf(tx, userId, hd)));
      const own = { ...combine(parts), settled: await lastSettled(tx, userId, [S, ...members]) };
      const alias = new Map(members.map((hd) => [hd, S]));
      const st = aliasState(own, alias);
      const v = new View(st);
      // Each row keeps the head it names when its base moves (the BASE RULE).
      const headOfRow = (r: Row): Row => ({ ...r, head: own.rowBases.get(r.id)?.head ?? frame?.rows.find((x) => x.id === r.id)?.head ?? S });
      const shown = { edited_at: ans.edited_at, tz: ans.tz };

      if (ans.item === 'figure') {
        const item = st.items.get(S);
        if (item === undefined || item.rev !== ans.rev || !['keep', 'take', 'per_copy'].includes(ans.choice)) return stale();
        const res = await applyEvent(tx, userId, edit, feed);
        if (!res.applied) return { applied: false, current: res.current };

        const exp = rowsOfSide(item.side, S);
        const baseRows = [...st.rowBases.values()];
        const d = decide(v, S, exp, baseRows, occId);
        let effect: Effect;
        if (ans.choice === 'take') {
          effect = takeEffect(v, S, exp, item.comps, occId);
        } else {
          effect = keepEffect(item.comps, d);
          if (ans.choice === 'per_copy') {
            const listed = emptyEffect();
            // res-answer.schema.json requires copies with per_copy.
            for (const c of ans.copies!) {
              // Only a copy of S, on S: per_copy decides this figure's copies.
              if (v.copies.get(c.occ)?.head !== S) continue;
              const status = c.status === 'removed' ? null : c.status;
              if ((v.copies.get(c.occ)!.status ?? null) !== status) listed.statuses.set(c.occ, status);
            }
            for (const [f, side] of Object.entries(ans.fields ?? {}) as [Field, 'app' | 'mfc'][]) {
              if (side !== 'mfc' || item.comps[f] !== 'conflict') continue;
              const value = mfcField(exp, f);
              if (v.field(S, f) !== value) listed.fields.set(f, value);
            }
            effect = mergeEffects(effect, listed);
          }
        }
        const out = render(v, S, effect, shown);
        const version = await answerVersion(tx);
        for (const w of out.writes) await applyEvent(tx, userId, { ...w, version: writeVersion(version, st.facets.get(w.facetKey)?.version) }, feed);
        const itemKey = `${FIGURE_ITEM_PREFIX}${S}`;
        await applyEvent(tx, userId, { facetKey: itemKey, op: 'delete', payload: '', version: writeVersion(version, st.facets.get(itemKey)?.version) }, feed);

        // REALIGN, and the knowing keeps: added by keep or per_copy, dropped once MFC counts them.
        const final = finalKinds(v, S, effect);
        const bases = realign(S, exp, final, (c) => effect.copyBases.get(c)?.removed ?? v.removedByImport(c));
        const add = new Map<string, KeptCopy>([...keptByAnswer(ans.choice, item.comps, d.removals, final)].map(([c, kind]) => [c, { head: S, kind }]));
        const gone = keptEndedByRealign(new Map([...st.kept, ...add]), final, bases.copyBases);
        await saveBases(tx, userId, item.raised, {
          rows: exp.map(headOfRow),
          rowsGone: lackedRows(exp, baseRows).map((r) => r.id),
          copies: bases.copyBases,
          // The answer is MFC's last statement for the WHOLE figure (U2-TWIN-800): a base another head
          // of the group holds for the field is replaced too. Left as it was, an import settled under
          // that head earlier outranks it (./alias.ts reads the head settled last; an answer settles no
          // frame), so the next import took the member's own value for an edit and raised the figure again.
          fields: [...bases.fieldBases].flatMap(([field, value]) =>
            [S, ...members.filter((hd) => own.fieldBases.get(hd)?.has(field) === true)].map((head) => ({ head, field, value })),
          ),
          items: { set: [], end: [S] },
          kept: { add: new Map([...add].filter(([c]) => !gone.includes(c))), gone: gone.filter((c) => st.kept.has(c)) },
        });
        return { applied: true, current: edit };
      }

      if (ans.item === 'change') {
        const key = `${CHANGE_ITEM_PREFIX}${S}`;
        const entry = v.json(st.facets.get(key)) as { rev: string; writes: Listed; undo: Listed } | null;
        if (entry === null || entry.rev !== ans.rev || !['undo', 'dismiss'].includes(ans.choice)) return stale();
        if (ans.choice === 'undo' && !stillHolds(v, S, entry.writes)) return stale();
        const res = await applyEvent(tx, userId, edit, feed);
        if (!res.applied) return { applied: false, current: res.current };
        const version = await answerVersion(tx);
        const add = new Map<string, KeptCopy>();
        if (ans.choice === 'undo') {
          for (const w of listedWrites(entry.undo, shown)) {
            await applyEvent(tx, userId, { ...w, version: writeVersion(version, st.facets.get(w.facetKey)?.version) }, feed);
          }
          // Each copy the change removed that the undo restores is kept against MFC's removal.
          for (const c of entry.writes.copies) {
            const back = entry.undo.copies.find((u) => u.occ === c.occ)?.status;
            if (c.status === 'removed' && isKind(back)) add.set(c.occ, { head: S, kind: back });
          }
        }
        await applyEvent(tx, userId, { facetKey: key, op: 'delete', payload: '', version: writeVersion(version, st.facets.get(key)?.version) }, feed);
        await saveKept(tx, userId, add, []);
        return { applied: true, current: edit };
      }
      // A held-edit card or an align-MFC entry: none is kept yet, so none is pending.
      return stale();
    },

    async applied(tx, userId, edits) {
      const occs = [...new Set(edits.flatMap((e) => /^occ\/([^/]+)\/(?:status|head)$/.exec(e.facetKey)?.slice(1, 2) ?? []))];
      if (occs.length === 0) return;
      const { rows } = await tx.query<{ occ_id: string; head_id: string; kind: Kind }>(
        'SELECT occ_id, head_id, kind FROM import_kept_copy WHERE user_id = $1 AND occ_id = ANY($2::uuid[])',
        [userId, occs],
      );
      const gone = keptEndedBy(new Map(rows.map((k) => [k.occ_id, { head: k.head_id, kind: k.kind }])), edits);
      if (gone.length > 0) await tx.query('DELETE FROM import_kept_copy WHERE user_id = $1 AND occ_id = ANY($2::uuid[])', [userId, gone]);
    },

    pendingReview,

    late: createLatePolicy(occIdKey),
  };
}

/** An answer's writes: the server's clock, the reserved server device, minted above each facet. */
async function answerVersion(tx: SqlClient): Promise<string> {
  return canonicalVersion({ instant: (await serverNow(tx)).iso, counter: 0, deviceId: SERVER_DEVICE_ID });
}

/** The MFC ids S's pending figure item states MFC's side for; none without an item. */
async function sideIdsOf(db: SqlClient, userId: string, S: string): Promise<string[]> {
  const { rows } = await db.query<{ side: string }>('SELECT side FROM import_figure_item WHERE user_id = $1 AND head_id = $2', [userId, S]);
  return rows.length > 0 ? Object.keys(JSON.parse(rows[0]!.side) as object) : [];
}

/** Which of these placeholder heads the member holds a copy or a figure value under. */
async function heldOf(db: SqlClient, userId: string, heads: readonly string[]): Promise<string[]> {
  if (heads.length === 0) return [];
  const { rows } = await db.query<{ head: string }>(
    `SELECT occ_head AS head FROM facet_state WHERE user_id = $1 AND occ_head = ANY($2::text[])
     UNION
     SELECT split_part(facet_key, '/', 2) FROM facet_state WHERE user_id = $1 AND facet_key = ANY($3::text[])`,
    [userId, heads, heads.flatMap((hd) => ['score', 'note', 'wishability'].map((f) => `uf/${hd}/${f}`))],
  );
  return rows.map((r) => r.head);
}

/** S's frame of its latest import (import_frame.before), or null: no frame, or one from before migration 0006. */
async function lastFrame(tx: SqlClient, userId: string, S: string): Promise<FrameBefore | null> {
  const { rows } = await tx.query<{ before: FrameBefore | null }>(
    'SELECT before FROM import_frame WHERE user_id = $1 AND head_id = $2 ORDER BY import_number DESC LIMIT 1',
    [userId, S],
  );
  return rows[0]?.before ?? null;
}

/** The states of one figure's heads as one state: every head's facets, bases, items and keeps. */
function combine(parts: readonly ImportState[]): ImportState {
  const union = <K, V>(pick: (s: ImportState) => ReadonlyMap<K, V>): Map<K, V> => new Map(parts.flatMap((s) => [...pick(s)]));
  return {
    facets: union((s) => s.facets),
    rowBases: union((s) => s.rowBases),
    copyBases: union((s) => s.copyBases),
    fieldBases: union((s) => s.fieldBases),
    items: union((s) => s.items),
    kept: union((s) => s.kept),
  };
}

async function rowIdsOf(tx: SqlClient, userId: string, S: string): Promise<string[]> {
  const { rows } = await tx.query<{ mfc_id: string }>('SELECT mfc_id FROM import_row_base WHERE user_id = $1 AND head_id = $2', [userId, S]);
  return rows.map((r) => r.mfc_id);
}
