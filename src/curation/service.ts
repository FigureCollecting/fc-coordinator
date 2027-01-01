// coordinator.v1 CurationService: a person who holds the right corrects the height of a product, and
// takes the correction back (fc-api-contract curation.proto). The rules of a change are the spine's
// (curation.v1); here it is decided WHO may ask, and what the app hears.
//
// THE RIGHT COMES FIRST, in Connect's requestGate: after the edge has authenticated the caller and
// before the body is read. So a request that is too large, no JSON or otherwise wrong is
// PERMISSION_DENIED for everybody without the right, like a good one. It is asked afresh on every call
// (../entitlements/catalogAdmin.ts). GetCapabilities passes the gate: it reports the right.
//
// THE PERSON comes from the session and goes to the spine as actor_sub, for its table. They are in no
// line, span, error text or answer: an error of the spine is never passed on, kept as a cause or
// logged with its text. A request with a field the contract does not have is refused.
//
// ONE LINE PER CALL, `curation.call`: operation, outcome, product, change and time. The gate writes it
// for a refusal, the handler for everything it answers, and the call's end for a body Connect refused
// before the handler ran.
//
// SAVED STAYS SAVED. The card after a change is a courtesy: when it cannot be read in time the answer
// is the record without it.
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, createContextKey, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import {
  CurationService,
  GetCapabilitiesResponseSchema,
  GetHeightResponseSchema,
  HeightRecordSchema,
  ProductRefSchema,
  SetHeightResponseSchema,
  UndoHeightResponseSchema,
  type HeightRecord,
  type ProductCard,
} from '@figurecollecting/fc-api-contract';
import type { HeightRecord as SpineRecord } from '@figurecollecting/ingest-contract/curation';
import { readProductsPayload, type SpineCatalog } from '../connect/catalog.js';
import { hasErrorInfo, withErrorInfo } from '../connect/errorInfo.js';
import { kCallerSubject } from '../connect/identity.js';
import { isEntitlementSubject, mayCorrectCatalog, type CatalogAdminAnswer } from '../entitlements/index.js';
import type { SpineCurationClient } from '../spine/spineCurationClient.js';

/** Four uuids, a number and a state of 64 characters are far below it. */
export const CURATION_READ_MAX_BYTES = 4 * 1024;
/** How long an answer waits for its card. Right (5 s) + change (10 s) + card stay under 20 s; the app waits 25. */
export const CARD_TIMEOUT_MS = 4_000;
/** The spine's pair for "two changes are under way": the one UNAVAILABLE that says this call wrote nothing. Not in a released contract yet. */
export const TOO_MANY_CHANGES = { reason: 'TOO_MANY_CHANGES', domain: 'figurecollecting.com' } as const;

/** Where a line goes: the app's logger in production (src/connect/register.ts). */
export type CurationLog = (level: 'info' | 'warn' | 'error', fields: Record<string, unknown>, message: string) => void;

export interface CurationRoutesDeps {
  /** `null` = SPINE_CURATION_URL unset: nobody is offered the correction, and the three calls answer UNAVAILABLE. */
  spineCuration: Pick<SpineCurationClient, 'getHeight' | 'setHeight' | 'undoHeight'> | null;
  /** Reads the card after a change; `null` = no card. */
  spineRead: Pick<SpineCatalog, 'getProducts'> | null;
  log?: CurationLog;
}

type Operation = 'GetCapabilities' | 'GetHeight' | 'SetHeight' | 'UndoHeight';
/** What became of a call. `unknown`: the change may or may not stand. `misconfigured`: the spine refused US, not the person. */
type Outcome = 'ok' | 'denied' | 'refused' | 'too_many' | 'unknown' | 'misconfigured' | 'unconfigured';

const LEVEL: Readonly<Record<Outcome, 'info' | 'warn' | 'error'>> = {
  ok: 'info', denied: 'info', refused: 'info', too_many: 'warn', unknown: 'warn', unconfigured: 'warn', misconfigured: 'error',
};

/** One call's line, written once whichever way the call ends. */
interface CallLine {
  /** A handler has it, and will write it. */
  begun: boolean;
  write(outcome: Outcome, fields?: Record<string, unknown>, level?: 'warn' | 'error'): void;
}
const kLine = createContextKey<CallLine | null>(null, { description: "fc-coordinator: a curation call's one line" });

/** An error the app may see, and the word for it on the line. */
interface Refusal {
  outcome: Outcome;
  error: ConnectError;
}

const refusal = (outcome: Outcome, code: Code, text: string): Refusal => ({ outcome, error: new ConnectError(text, code) });

/**
 * The spine's error as the app hears it. Only the code and the one named pair are read; the text is
 * ours. Only TOO_MANY_CHANGES says that nothing was written, and says it of this call: after a lost
 * answer an error on the repeat tells nothing about the first one.
 */
function relay(err: unknown): Refusal {
  const from = ConnectError.from(err);
  switch (from.code) {
    case Code.InvalidArgument:
      return refusal('refused', from.code, 'the request was refused');
    case Code.NotFound:
      return refusal('refused', from.code, 'no product has this id');
    case Code.FailedPrecondition:
      return refusal('refused', from.code, 'the height is not as it was last seen: read it again');
    case Code.DeadlineExceeded:
      return refusal('unknown', from.code, 'the answer did not come in time: repeat with the same request_id');
    case Code.Unavailable:
      if (hasErrorInfo(from, TOO_MANY_CHANGES)) {
        const { outcome, error } = refusal('too_many', from.code, 'other changes are under way: this call wrote nothing, repeat with the same request_id');
        return { outcome, error: withErrorInfo(error, TOO_MANY_CHANGES) };
      }
      return refusal('unknown', from.code, 'corrections are unavailable: repeat with the same request_id');
    case Code.PermissionDenied:
    case Code.Unauthenticated:
      return refusal('misconfigured', Code.Internal, 'the correction failed: read the height again');
    default:
      return refusal('unknown', Code.Internal, 'the correction failed: read the height again');
  }
}

/** The spine's record, field for field. One without a product or a state is no record: the change is then unknown. */
function toRecord(r: SpineRecord): HeightRecord {
  if (r.headId === '' || r.state === '') throw new ConnectError('the spine answered without a product or a state', Code.Internal);
  const { headId, heightMm, origin, state, undoChangeId, changeId } = r;
  // The two contracts number the origins alike (test/curation/contract.test.ts).
  return create(HeightRecordSchema, { headId, origin: origin as number, state, undoChangeId, changeId, ...(heightMm === undefined ? {} : { heightMm }) });
}

/**
 * An id for the line: uuid-shaped, and not the caller's own account id sent in the wrong field.
 * LIMIT: when the outcome is unknown the line names the id that was asked for, because that product may
 * have been changed. Another person's account id sent as head_id would then stand there as a product.
 */
const lineId = (id: string, subject: string): string | undefined =>
  isEntitlementSubject(id) && id.toLowerCase() !== subject.toLowerCase() ? id.toLowerCase() : undefined;

export function createCurationRoutes(deps: CurationRoutesDeps): (router: ConnectRouter) => void {
  const log: CurationLog = deps.log ?? (() => {});

  const lineOf = (operation: Operation): CallLine => {
    const from = performance.now();
    let written = false;
    return {
      begun: false,
      write(outcome, fields = {}, level = undefined) {
        if (written) return;
        written = true;
        log(level ?? LEVEL[outcome], { event: 'curation.call', operation, outcome, ms: Math.round(performance.now() - from), ...fields }, 'curation call');
      },
    };
  };

  const subjectOf = (ctx: HandlerContext): string => {
    const subject = ctx.values.get(kCallerSubject);
    if (subject === null) throw new ConnectError('a correction needs a signed-in person', Code.Unauthenticated);
    return subject;
  };
  const rightOf = (ctx: HandlerContext): Promise<CatalogAdminAnswer> => mayCorrectCatalog(subjectOf(ctx));

  /**
   * A caller who has left, or whose own time limit has passed, before the spine was asked: nothing is
   * asked for them any more. Connect would still run the handler. Once the spine is asked, its answer counts.
   */
  const stillWanted = (ctx: HandlerContext, line: CallLine): void => {
    if (!ctx.signal.aborted) return;
    line.write('refused');
    throw new ConnectError('the time of this call has ended: repeat with the same request_id', Code.DeadlineExceeded);
  };

  const gate = async (ctx: HandlerContext): Promise<void> => {
    const line = lineOf(ctx.method.name as Operation);
    if (ctx.method.name !== CurationService.method.getCapabilities.name) {
      const right = await rightOf(ctx);
      if (right !== 'yes') {
        line.write('denied', { right }, right === 'unknown' ? 'warn' : undefined);
        // One text whatever the reason.
        throw new ConnectError('this account may not correct sizes', Code.PermissionDenied);
      }
    }
    stillWanted(ctx, line);
    ctx.values.set(kLine, line);
    // Connect ends the signal after its answer: with no handler begun, it has refused the body itself.
    // A caller who leaves ends it too, but a handler under way then still writes what became of the change.
    ctx.signal.addEventListener('abort', () => {
      if (!line.begun) line.write('refused');
    }, { once: true });
  };

  /** The call's line, from here on the handler's to write. The gate set it: no gate, no line, no call. */
  const begin = (ctx: HandlerContext): CallLine => {
    const line = ctx.values.get(kLine);
    if (line === null) throw new ConnectError('the right was not asked', Code.Internal);
    stillWanted(ctx, line);
    line.begun = true;
    return line;
  };

  /** A call behind the gate: the unknown fields of a binary body, the spine, and the one line. */
  const answer = async (request: { headId: string; $unknown?: unknown[] | undefined }, ctx: HandlerContext, ask: (spine: NonNullable<CurationRoutesDeps['spineCuration']>, subject: string) => Promise<SpineRecord>, withCard: boolean): Promise<{ record: HeightRecord; card?: ProductCard }> => {
    const line = begin(ctx);
    const subject = subjectOf(ctx);
    const refuse = ({ outcome, error }: Refusal, product?: string): never => {
      line.write(outcome, product === undefined ? {} : { product }, error.code === Code.Internal ? 'error' : undefined);
      throw error;
    };
    // JSON with an unknown key never gets here (ignoreUnknownFields: false); binary keeps the field aside.
    if ((request.$unknown?.length ?? 0) > 0) return refuse(refusal('refused', Code.InvalidArgument, 'the request was refused'));
    if (deps.spineCuration === null) return refuse(refusal('unconfigured', Code.Unavailable, 'corrections are not available'));

    let record: HeightRecord;
    try {
      record = toRecord(await ask(deps.spineCuration, subject));
    } catch (err) {
      const heard = relay(err);
      // These two do not say that the product was found: whatever id was sent, it is not called one.
      const unfound = heard.error.code === Code.NotFound || heard.error.code === Code.InvalidArgument;
      return refuse(heard, unfound ? undefined : lineId(request.headId, subject));
    }
    const card = withCard ? await cardOf(record.headId, request.headId) : null;
    const change = lineId(record.changeId, subject);
    line.write('ok', {
      product: lineId(record.headId, subject),
      ...(change === undefined ? {} : { change }),
      ...(withCard ? { card: card !== null } : {}),
    });
    return { record, ...(card === null ? {} : { card }) };
  };

  /**
   * The card GetProducts would send, or null. Read without the caller's assertion: a card carries no
   * number the assertion opens, and minting one would write their audit line into this call's trace.
   */
  const cardOf = async (headId: string, asked: string): Promise<ProductCard | null> => {
    const { spineRead } = deps;
    if (spineRead === null) return null;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(resolve, CARD_TIMEOUT_MS, null);
    });
    try {
      const page = await Promise.race([spineRead.getProducts([{ productId: headId }], new Date().toISOString(), null, { pageSize: 1, pageToken: '' }), late]);
      const card = page === null ? undefined : readProductsPayload(page.productsJson)?.products[0];
      if (card === undefined || card.headId !== headId) return null;
      card.requestedAs = [create(ProductRefSchema, { ref: { case: 'headId', value: asked } })];
      return card;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  return (router) => {
    router.service(
      CurationService,
      {
        getCapabilities: async (_request, ctx) => {
          const line = begin(ctx);
          const right = await rightOf(ctx);
          line.write('ok', { right }, right === 'unknown' ? 'warn' : undefined);
          return create(GetCapabilitiesResponseSchema, { canCorrectHeight: right === 'yes' && deps.spineCuration !== null });
        },
        getHeight: async (request, ctx) =>
          create(GetHeightResponseSchema, await answer(request, ctx, (spine) => spine.getHeight(request.headId), false)),
        setHeight: async (request, ctx) => {
          const { headId, heightMm, expectedState, requestId } = request;
          return create(SetHeightResponseSchema, await answer(request, ctx, (spine, actorSub) => spine.setHeight({ headId, heightMm, expectedState, requestId, actorSub }), true));
        },
        undoHeight: async (request, ctx) => {
          const { headId, changeId, expectedState, requestId } = request;
          return create(UndoHeightResponseSchema, await answer(request, ctx, (spine, actorSub) => spine.undoHeight({ headId, changeId, expectedState, requestId, actorSub }), true));
        },
      },
      { readMaxBytes: CURATION_READ_MAX_BYTES, jsonOptions: { ignoreUnknownFields: false }, requestGate: gate },
    );
  };
}
