/**
 * catalogAdmin.ts — may this person correct the catalogue?
 *
 * TWO QUESTIONS, BOTH AN EXPLICIT YES: `member` of the app and `admin` of the catalogue object.
 * The model knows `admin` of an app as a right of its own, so the grant hangs off an object made for
 * it (app:fc-catalog) and opens nothing else; `member` keeps it from outliving the membership.
 *
 * NOT grantsForSubject. That answer is cached for half a minute by the subject alone, for one
 * question. Through it a yes for stock numbers would be a yes for writing what every user sees, and a
 * right taken away would last until the entry expired. Here every call asks afresh, keeps nothing and
 * shares nothing with another call.
 *
 * ANYTHING BUT TWO YESES IS A NO: a deny, an error, a timeout, no model pinned. `unknown` tells the
 * operator that the question was not answered; it opens as little as `no`. Nothing here throws, and
 * nothing here writes the subject down.
 */
import { check, type Question } from './grants.js';
import { isEntitlementSubject } from './subject.js';

export type CatalogAdminAnswer = 'yes' | 'no' | 'unknown';

const QUESTIONS: readonly Question[] = [
  { relation: 'member', object: 'app:figurecollecting', quiet: true },
  { relation: 'admin', object: 'app:fc-catalog', quiet: true },
];

/** Both questions together, a token mint and its one retry included: the change itself still has to fit the app's wait. */
export const CATALOG_ADMIN_BUDGET_MS = 5_000;

export async function mayCorrectCatalog(subject: string, env: NodeJS.ProcessEnv = process.env): Promise<CatalogAdminAnswer> {
  if (!isEntitlementSubject(subject)) return 'no';
  // Unpinned, OpenFGA answers by whichever model is the latest: good enough to hide a number, not to open a write.
  if ((env.OPENFGA_MODEL_ID?.trim() ?? '') === '') return 'unknown';

  const ask = async (question: Question): Promise<CatalogAdminAnswer> => {
    const { allowed, errored, reason } = await check(subject, question, env, Date.now());
    if (errored || reason !== undefined) return 'unknown';
    return allowed ? 'yes' : 'no';
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<CatalogAdminAnswer[]>((resolve) => {
    timer = setTimeout(resolve, CATALOG_ADMIN_BUDGET_MS, ['unknown']);
  });
  try {
    const answers = await Promise.race([Promise.all(QUESTIONS.map(ask)), late]);
    if (answers.length === QUESTIONS.length && answers.every((a) => a === 'yes')) return 'yes';
    return answers.includes('no') ? 'no' : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}
