// ============================================================================
// Device enrolment, revocation and session introspection.
//
// ENROLMENT is the bootstrap AND the revocation point (plan §A.4, "Identity").
// At first sign-in the client presents its public JWK inside a normal DPoP
// proof — the signature is the presentation, so the key is proven, never merely
// claimed in a request body. What is stored is the thumbprint plus the PUBLIC
// parameters, nothing else.
//
// REVOCATION sets `revoked_at`. It never deletes: a revoked key stays auditable
// and the partial unique index lets the same key be enrolled again later as a
// NEW row. Ending one device touches neither the user's credentials (which live
// in Authentik) nor any other device.
//
// NO ROUTE HERE ATTACHES A GUARD. Authentication happens in the global hook in
// plugin.ts, which is deny-by-default; a route only ever declares how it is
// WEAKENED. `/auth/devices` declares `enrolment` because its key cannot be in
// the device table yet. Everything else says nothing and is fully guarded.
//
// Input validation is written out rather than left to a JSON schema: these
// routes take three scalars between them, and an explicit 400 is easier to read than a schema whose failure mode is a 500 on an absent body.
// ============================================================================
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthRuntime } from './plugin.js';
import { isWholeSecond, signedInJustNow } from './signIn.js';
import type { EnrolledDevice } from '../db/devices.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LABEL_LENGTH = 100;

export interface AuthRoutesOptions {
  runtime: AuthRuntime;
  /** The hook's own answer to a sign-in that no renewal can help. */
  refuseEnded: (reply: FastifyReply) => FastifyReply;
  /**
   * Mounted under this, so the whole surface moves with the edge. Written as a
   * concatenation rather than an encapsulated `app.register({ prefix })` on
   * purpose: these routes are literal strings in this file, and keeping
   * registration SYNCHRONOUS on the root instance preserves the one ordering
   * rule the deny-by-default hook depends on. Empty serves them at the root.
   */
  prefix?: string;
}

/**
 * NO ANSWER about the sign-in: 503, and no challenge, because a 401 is what makes the app give up the
 * sign-in. The app keeps it and tries again. The global hook answers with this too.
 */
export function unconfirmed(reply: FastifyReply): FastifyReply {
  return reply.code(503).send({ error: 'signin_unconfirmed' });
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthRoutesOptions): void {
  const { runtime } = options;
  const at = (path: string): string => `${options.prefix ?? ''}${path}`;

  app.post(at('/auth/devices'), { config: { auth: 'enrolment' } }, async (request, reply) => {
    const caller = request.callerIdentity!;
    const proof = request.dpopProof!;

    const label = (request.body as { label?: unknown } | null | undefined)?.label;
    if (label !== undefined && (typeof label !== 'string' || label.length > MAX_LABEL_LENGTH)) {
      return reply.code(400).send({ error: 'invalid_label' });
    }

    // A NEW KEY ONLY RIGHT AFTER THE SIGN-IN (signIn.ts, signedInJustNow), judged before anything is written. A key
    // that is there already is answered from its row and never enrolled again: one revoked meanwhile stays revoked.
    const mode = runtime.config.signInCheck;
    let there: EnrolledDevice | undefined;
    if (mode !== 'off' && !signedInJustNow(request.signInTime)) {
      const found = await runtime.devices.findEnrolled(caller.sub, proof.jkt);
      if (found === undefined && mode === 'enforce') {
        request.log.warn({ auth_outcome: 'signin_not_fresh' }, 'refused a new device key');
        return options.refuseEnded(reply);
      }
      if (found === undefined) request.log.info({ signin_check: 'signin_not_fresh' }, 'a new device key would be refused');
      if (mode === 'enforce') there = found;
    }

    const state = await runtime.devices.ensureAppUser(caller.sub);
    if (state === 'deleted') {
      request.log.warn({ auth_outcome: 'user_soft_deleted' }, 'refused enrolment');
      return reply.code(403).send({ error: 'account_closed' });
    }

    const device =
      there ??
      (await runtime.devices.enroll({
        userId: caller.sub,
        jkt: proof.jkt,
        jwk: proof.jwk as Record<string, unknown>,
        label: typeof label === 'string' ? label : undefined,
      }));

    // A negative cache entry may exist for a key that was tried before it was
    // enrolled; drop it so the very next request with this key is bound.
    runtime.bindings.invalidate(caller.sub, device.jkt);

    // The one place deviceId goes from null to known.
    caller.deviceId = device.deviceId;

    return reply.code(device.created ? 201 : 200).send({
      deviceId: device.deviceId,
      jkt: device.jkt,
      enrolledAt: device.enrolledAt,
      created: device.created,
    });
  });

  app.post<{ Params: { deviceId: string } }>(
    at('/auth/devices/:deviceId/revoke'),
    async (request, reply) => {
      const caller = request.callerIdentity!;
      const { deviceId } = request.params;
      if (!UUID.test(deviceId)) return reply.code(400).send({ error: 'invalid_device_id' });

      const revoked = await runtime.devices.revoke({ userId: caller.sub, deviceId });
      if (revoked === undefined) {
        // Not this user's device, or no such device. The two are reported
        // identically on purpose: a 404 that distinguishes them is a device-id
        // oracle for any authenticated user.
        return reply.code(404).send({ error: 'device_not_found' });
      }

      runtime.bindings.invalidate(caller.sub, revoked.jkt);
      return reply.code(200).send({
        deviceId: revoked.deviceId,
        revokedAt: revoked.revokedAt,
        revoked: revoked.changed,
      });
    },
  );

  /** Keep that the caller's sign-in of this second has ended. Not kept is said, so that the app reports it again. */
  const end = async (request: FastifyRequest, reply: FastifyReply, authTime: number): Promise<FastifyReply> => {
    const { sub } = request.callerIdentity!;
    const own = request.signInTime!;
    const current = authTime === own;
    try {
      if (current) await runtime.signIns.end(sub, own, 'call');
      else if (!(await runtime.signIns.endEarlier(sub, authTime, own))) {
        request.log.warn({ auth_outcome: 'too_many_reported' }, 'a reported sign-out was not kept');
        return reply.code(429).send({ error: 'too_many_reported' });
      }
    } catch {
      request.log.warn({ auth_outcome: 'store_unavailable' }, 'a sign-out could not be kept');
      return unconfirmed(reply);
    }
    request.log.info({ event: 'signin.ended' }, 'sign-in ended');
    // `current`: it was the caller's own sign-in, so the caller is signed out now.
    return reply.code(200).send({ ended: true, current });
  };

  // Every copy of the caller's token, and every token renewed from it, names the same sign-in and ends with it.
  app.post(at('/auth/session/end'), { config: { endsOwnSignIn: true } }, async (request, reply) => {
    const authTime = request.signInTime;
    // A time in fractions names no sign-in the tables can hold; the sign-in server writes whole seconds.
    if (!isWholeSecond(authTime)) return unconfirmed(reply);
    return end(request, reply, authTime);
  });

  // For a sign-out made without a connection: the app kept that sign-in's time and reports it after the next one.
  // Never a later sign-in than the caller's own, so an old token cannot end the ones made since.
  app.post(at('/auth/session/end-earlier'), async (request, reply) => {
    const authTime = (request.body as { authTime?: unknown } | null | undefined)?.authTime;
    if (!isWholeSecond(authTime) || authTime > request.signInTime!) return reply.code(400).send({ error: 'invalid_auth_time' });
    return end(request, reply, authTime);
  });

  app.get(at('/auth/session'), async (request) => {
    const caller = request.callerIdentity!;
    return { userId: caller.sub, deviceId: caller.deviceId, jkt: caller.jkt };
  });
}
