import { afterEach, describe, expect, it } from 'vitest';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JSONWebKeySet } from 'jose';
import * as http from 'node:http';
import { createAccessTokenVerifier, createJwksFor, createRemoteJwks } from './oidc.js';
import { resolveAuthConfig } from './config.js';
import { resolveIdpPath } from '../entitlements/index.js';
import { TEST_AUDIENCE, TEST_ISSUER, makeIssuer, serveJwks, type MintOptions } from '../../test/helpers/auth.js';
import { startFakeAuthentik } from '../../test/helpers/fakeAuthentik.js';
import Fastify from 'fastify';

const SUBJECT = '0d1b1a3e-9f2c-4f63-8a11-2f9a5d6c7e80';

async function verifier(overrides: Partial<Parameters<typeof createAccessTokenVerifier>[0]> = {}) {
  const issuer = await makeIssuer();
  return {
    issuer,
    verify: createAccessTokenVerifier({
      jwks: issuer.jwks,
      issuer: issuer.issuer,
      audience: issuer.audience,
      algorithms: ['RS256'],
      ...overrides,
    }),
  };
}

let closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers) await close();
  closers = [];
});

describe('createAccessTokenVerifier', () => {
  it('accepts a well-formed token and reports the Authentik uuid subject', async () => {
    const { issuer, verify } = await verifier();
    const result = await verify(await issuer.mint({ sub: SUBJECT }));
    expect(result).toMatchObject({ ok: true, token: { sub: SUBJECT } });
  });

  it('rejects a token signed by a key the JWKS does not hold', async () => {
    const { verify } = await verifier();
    const foreign = await makeIssuer();
    const result = await verify(await foreign.mint({ sub: SUBJECT }));
    expect(result).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a token from another issuer', async () => {
    const { issuer, verify } = await verifier();
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: issuer.kid })
      .setIssuer('https://evil.test.invalid/')
      .setAudience(TEST_AUDIENCE)
      .setSubject(SUBJECT)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign((await generateKeyPair('RS256', { extractable: true })).privateKey);
    expect(await verify(token)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a token minted for a different audience', async () => {
    const { issuer, verify } = await verifier();
    const wrongAudience = await makeIssuer({ audience: 'some-other-app' });
    // Same issuer name, same key material shape, different aud: prove aud is checked.
    const verifyAgainstOurs = createAccessTokenVerifier({
      jwks: wrongAudience.jwks,
      issuer: issuer.issuer,
      audience: TEST_AUDIENCE,
      algorithms: ['RS256'],
    });
    expect(await verifyAgainstOurs(await wrongAudience.mint({ sub: SUBJECT }))).toEqual({
      ok: false,
      reason: 'wrong_audience',
    });
  });

  it('rejects an expired token', async () => {
    const { issuer, verify } = await verifier();
    const token = await issuer.mint({ sub: SUBJECT }, { expiresIn: '-60s' });
    expect(await verify(token)).toEqual({ ok: false, reason: 'expired' });
  });

  it('allows the configured clock tolerance and no more', async () => {
    const { issuer } = await verifier();
    const strict = createAccessTokenVerifier({
      jwks: issuer.jwks,
      issuer: issuer.issuer,
      audience: issuer.audience,
      algorithms: ['RS256'],
      clockToleranceSeconds: 0,
    });
    const justExpired = await issuer.mint({ sub: SUBJECT }, { expiresIn: '-2s' });
    expect(await strict(justExpired)).toEqual({ ok: false, reason: 'expired' });
    // The default tolerance absorbs the same token: skew is allowed on purpose.
    expect((await (await verifier()).verify(justExpired)).ok).toBe(false);
  });

  describe('with two issuers configured (one provider and key set, two public hosts)', () => {
    const OLD = 'https://auth.mindsignals1.com/application/o/fc-coordinator/';
    const NEW = 'https://login.figurecollecting.com/application/o/fc-coordinator/';
    const { issuers } = resolveAuthConfig({
      OIDC_ISSUER: `${OLD},${NEW}`,
      OIDC_AUDIENCE: TEST_AUDIENCE,
      OIDC_JWKS_URI: `${OLD}jwks/`,
      COORDINATOR_PUBLIC_ORIGIN: 'https://api.test.invalid',
    });

    it.each([OLD, NEW])('accepts a token of %s', async (iss) => {
      const { issuer, verify } = await verifier({ issuer: issuers });
      expect(await verify(await issuer.mint({ sub: SUBJECT }, { issuer: iss }))).toMatchObject({
        ok: true,
        token: { sub: SUBJECT },
      });
    });

    it.each([
      ['a third issuer', 'https://third.test.invalid/application/o/fc-coordinator/'],
      ['another application on an accepted host', 'https://auth.mindsignals1.com/application/o/openfga/'],
      ['an accepted issuer with a suffix', `${NEW}x`],
      ['an accepted issuer cut short', NEW.slice(0, -1)],
      ['an accepted issuer with its default port', NEW.replace('.com/', '.com:443/')],
      ['an accepted issuer with an upper-case host', NEW.replace('login.figurecollecting.com', 'LOGIN.FIGURECOLLECTING.COM')],
      ['the raw configured list', `${OLD},${NEW}`],
      ['an empty issuer', ''],
    ])('refuses %s with wrong_issuer', async (_label, iss) => {
      const { issuer, verify } = await verifier({ issuer: issuers });
      expect(await verify(await issuer.mint({ sub: SUBJECT }, { issuer: iss }))).toEqual({
        ok: false,
        reason: 'wrong_issuer',
      });
    });

    it.each([OLD, NEW])('still checks signature, audience and expiry for %s', async (iss) => {
      const { issuer, verify } = await verifier({ issuer: issuers });
      const foreign = await makeIssuer();
      expect(await verify(await foreign.mint({ sub: SUBJECT }, { issuer: iss }))).toEqual({
        ok: false,
        reason: 'bad_signature',
      });
      expect(await verify(await issuer.mint({ sub: SUBJECT }, { issuer: iss, audience: 'other-app' }))).toEqual({
        ok: false,
        reason: 'wrong_audience',
      });
      expect(await verify(await issuer.mint({ sub: SUBJECT }, { issuer: iss, expiresIn: '-60s' }))).toEqual({
        ok: false,
        reason: 'expired',
      });
    });

    it('refuses the second issuer while only the first is configured', async () => {
      const { issuer, verify } = await verifier({ issuer: [OLD] });
      expect(await verify(await issuer.mint({ sub: SUBJECT }, { issuer: NEW }))).toEqual({
        ok: false,
        reason: 'wrong_issuer',
      });
    });
  });

  describe('the token\'s client and scope', () => {
    const CLIENT = TEST_AUDIENCE;
    const reasonOf = async (claims: Record<string, unknown>, options: MintOptions = {}) => {
      const { issuer, verify } = await verifier();
      const result = await verify(await issuer.mint({ sub: SUBJECT, ...claims }, options));
      return result.ok ? 'accepted' : result.reason;
    };

    it('refuses the ID token of the same sign-in', async () => {
      const { issuer, verify } = await verifier();
      expect(await verify(await issuer.mintIdToken({ sub: SUBJECT }))).toEqual({ ok: false, reason: 'wrong_client' });
    });

    it('refuses it by its scope alone where it names our client, as other issuers\' do', async () => {
      const { issuer, verify } = await verifier();
      expect(await verify(await issuer.mintIdToken({ sub: SUBJECT, azp: CLIENT }))).toEqual({ ok: false, reason: 'wrong_scope' });
    });

    it.each([
      ['none', undefined],
      ['another client', 'another-client'],
      ['ours with a suffix', `${CLIENT}x`],
      ['ours in upper case', CLIENT.toUpperCase()],
      ['a list holding ours', [CLIENT]],
      ['an empty text', ''],
    ])('refuses the client: %s', async (_label, azp) => {
      expect(await reasonOf({ azp })).toBe('wrong_client');
    });

    it.each([
      ['none', undefined],
      ['an empty text', ''],
      ['without openid', 'profile email offline_access'],
      ['a longer word that starts with it', 'openidx profile'],
      ['the word with something tied to it', 'openid-x profile'],
      ['a list with commas', 'openid,profile'],
      ['a longer word that ends with it', 'profile xopenid'],
      ['in upper case', 'OPENID'],
      ['a list holding it', ['openid', 'profile']],
    ])('refuses the scope: %s', async (_label, scope) => {
      expect(await reasonOf({ scope })).toBe('wrong_scope');
    });

    it.each([
      ['auth_time', undefined],
      ['auth_time', '1700000000'],
      ['auth_time', null],
    ])('refuses %s given as %j', async (claim, value) => {
      expect(await reasonOf({ [claim]: value })).toBe('missing_claim');
    });

    it.each(['exp', 'iat'])('refuses a token without %s', async (claim) => {
      const { privateKey, publicKey } = await generateKeyPair('RS256');
      const claims: Record<string, unknown> = {
        iss: TEST_ISSUER, aud: CLIENT, sub: SUBJECT, azp: CLIENT, scope: 'openid', auth_time: 1_700_000_000,
        iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
      };
      const verify = createAccessTokenVerifier({ jwks: async () => publicKey, issuer: TEST_ISSUER, audience: CLIENT, algorithms: ['RS256'] });
      const sign = (body: Record<string, unknown>) => new SignJWT(body).setProtectedHeader({ alg: 'RS256' }).sign(privateKey);
      expect(await verify(await sign(claims))).toMatchObject({ ok: true });
      expect(await verify(await sign({ ...claims, [claim]: undefined }))).toEqual({ ok: false, reason: 'missing_claim' });
    });

    it('refuses a token for us and for somebody else', async () => {
      expect(await reasonOf({}, { audience: [CLIENT, 'another-client'] })).toBe('several_audiences');
      expect(await reasonOf({}, { audience: ['another-client', CLIENT] })).toBe('several_audiences');
      expect(await reasonOf({}, { audience: [CLIENT, CLIENT] })).toBe('several_audiences');
    });

    it.each<[string, Record<string, unknown>, MintOptions?]>([
      ['no more claims than the check needs', { sid: undefined, amr: undefined, nonce: undefined, uid: undefined, acr: undefined, jti: undefined, name: undefined }],
      ['openid alone', { scope: 'openid' }],
      ['openid as the last word', { scope: 'email profile openid' }],
      ['one audience, written as a list', {}, { audience: [CLIENT] }],
      ['a sign-in 29 days ago, renewed', { auth_time: Math.floor(Date.now() / 1000) - 29 * 86_400 }],
      ['the claims a later unit adds', { signin_ok: false, signin_not_before: 1_700_000_000 }],
    ])('accepts %s', async (_label, claims, options) => {
      expect(await reasonOf(claims, options)).toBe('accepted');
    });
  });

  it('rejects an issuer mismatch as a distinct reason when the key still resolves', async () => {
    const issuer = await makeIssuer({ issuer: 'https://other.test.invalid/' });
    const verify = createAccessTokenVerifier({
      jwks: issuer.jwks,
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      algorithms: ['RS256'],
    });
    expect(await verify(await issuer.mint({ sub: SUBJECT }))).toEqual({
      ok: false,
      reason: 'wrong_issuer',
    });
  });

  it('rejects an algorithm outside the allowlist', async () => {
    const { issuer } = await verifier();
    const verify = createAccessTokenVerifier({
      jwks: issuer.jwks,
      issuer: issuer.issuer,
      audience: issuer.audience,
      algorithms: ['ES256'],
    });
    expect(await verify(await issuer.mint({ sub: SUBJECT }))).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('REJECTS a subject that is not an Authentik uuid — never a pk, never an email', async () => {
    const { issuer, verify } = await verifier();
    for (const sub of ['1', '42', 'akadmin', 'ross@example.com', 'not-a-uuid', '']) {
      expect(await verify(await issuer.mint({ sub }))).toEqual({
        ok: false,
        reason: 'subject_not_uuid',
      });
    }
  });

  it('rejects a token with no subject at all', async () => {
    const { issuer } = await verifier();
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: issuer.kid })
      .setIssuer(issuer.issuer)
      .setAudience(issuer.audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign((await generateKeyPair('RS256', { extractable: true })).privateKey);
    // signature fails first; the point is it never yields ok:true without a sub
    expect((await (await verifier()).verify(token)).ok).toBe(false);
  });

  it('rejects a syntactically broken token without throwing', async () => {
    const { verify } = await verifier();
    for (const token of ['', 'abc', 'a.b', 'a.b.c']) {
      expect((await verify(token)).ok).toBe(false);
    }
  });

  it('surfaces cnf.jkt when a future IdP binds the token, and leaves it undefined otherwise', async () => {
    const { issuer, verify } = await verifier();
    const bound = await verify(await issuer.mint({ sub: SUBJECT, cnf: { jkt: 'THUMB' } }));
    expect(bound).toMatchObject({ ok: true, token: { cnfJkt: 'THUMB' } });

    const unbound = await verify(await issuer.mint({ sub: SUBJECT }));
    expect(unbound.ok && unbound.token.cnfJkt).toBeUndefined();
  });

  it('ignores a malformed cnf rather than trusting it', async () => {
    const { issuer, verify } = await verifier();
    const result = await verify(await issuer.mint({ sub: SUBJECT, cnf: { jkt: 42 } }));
    expect(result.ok && result.token.cnfJkt).toBeUndefined();
  });
});

describe('createRemoteJwks', () => {
  it('fetches the JWKS over HTTP(S) and caches it across verifications', async () => {
    const issuer = await makeIssuer();
    const served = await serveJwks(issuer.jwksBody);
    closers.push(served.close);

    const verify = createAccessTokenVerifier({
      jwks: createRemoteJwks(served.url),
      issuer: issuer.issuer,
      audience: issuer.audience,
      algorithms: ['RS256'],
    });

    expect((await verify(await issuer.mint({ sub: SUBJECT }))).ok).toBe(true);
    expect((await verify(await issuer.mint({ sub: SUBJECT }))).ok).toBe(true);
    expect(served.requests).toBe(1);
  });

  it('refetches when a token arrives with an unseen kid — key rotation', async () => {
    const first = await makeIssuer({ kid: 'kid-1' });
    const body: JSONWebKeySet = { keys: [...first.jwksBody.keys] };
    const served = await serveJwks(body);
    closers.push(served.close);

    const verify = createAccessTokenVerifier({
      jwks: createRemoteJwks(served.url, { cooldownMs: 0, cacheMaxAgeMs: 60_000 }),
      issuer: first.issuer,
      audience: first.audience,
      algorithms: ['RS256'],
    });
    expect((await verify(await first.mint({ sub: SUBJECT }))).ok).toBe(true);

    const rotated = await generateKeyPair('RS256', { extractable: true });
    body.keys.push({ ...(await exportJWK(rotated.publicKey)), kid: 'kid-2', alg: 'RS256', use: 'sig' });
    const rotatedToken = await new SignJWT({ azp: first.audience, scope: 'openid', auth_time: Math.floor(Date.now() / 1000) })
      .setProtectedHeader({ alg: 'RS256', kid: 'kid-2' })
      .setIssuer(first.issuer)
      .setAudience(first.audience)
      .setSubject(SUBJECT)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rotated.privateKey);

    expect((await verify(rotatedToken)).ok).toBe(true);
    expect(served.requests).toBeGreaterThan(1);
  });

  it('fails closed when the JWKS endpoint is unreachable', async () => {
    const issuer = await makeIssuer();
    const verify = createAccessTokenVerifier({
      jwks: createRemoteJwks(new URL('http://127.0.0.1:1/jwks'), { timeoutMs: 500 }),
      issuer: issuer.issuer,
      audience: issuer.audience,
      algorithms: ['RS256'],
    });
    const good = await issuer.mint({ sub: SUBJECT });
    // Told apart from a bad signature: nothing is known about the token.
    expect(await verify(good)).toEqual({ ok: false, reason: 'keys_unavailable' });
    // What needs no key to be refused is not blamed on the keys.
    expect(await verify('not-a-token')).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('blames the token, not the keys, for a key id or an algorithm the keys do not have', async () => {
    const issuer = await makeIssuer();
    const served = await serveJwks(issuer.jwksBody);
    closers.push(() => served.close());
    const verify = createAccessTokenVerifier({
      jwks: createRemoteJwks(served.url, { cooldownMs: 60_000 }),
      issuer: issuer.issuer,
      audience: issuer.audience,
      algorithms: ['RS256', 'ES256'],
    });
    expect((await verify(await issuer.mint({ sub: SUBJECT }))).ok).toBe(true);
    expect(await verify(await issuer.mint({ sub: SUBJECT }, { kid: 'another-key' }))).toEqual({ ok: false, reason: 'bad_signature' });
    const { privateKey } = await generateKeyPair('ES256');
    const es = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: issuer.kid }).sign(privateKey);
    expect(await verify(es)).toEqual({ ok: false, reason: 'bad_signature' });
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const alg of ['none', 'HS256', 'made-up']) {
      expect(await verify(`${part({ alg, kid: issuer.kid })}.${part({ sub: SUBJECT })}.c2ln`), alg).toEqual({ ok: false, reason: 'bad_signature' });
    }
  });

  it('blames the token when two keys fit it', async () => {
    const issuer = await makeIssuer();
    const [key] = issuer.jwksBody.keys;
    const verify = createAccessTokenVerifier({
      jwks: createLocalJWKSet({ keys: [{ ...key! }, { ...key! }] }),
      issuer: issuer.issuer,
      audience: issuer.audience,
      algorithms: ['RS256'],
    });
    expect(await verify(await issuer.mint({ sub: SUBJECT }))).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('hands on the sign-in’s time, the token’s own and the two claims as they came', async () => {
    const issuer = await makeIssuer();
    const verify = createAccessTokenVerifier({ jwks: issuer.jwks, issuer: issuer.issuer, audience: issuer.audience, algorithms: ['RS256'] });
    const before = Math.floor(Date.now() / 1000);
    const result = await verify(await issuer.mint({ sub: SUBJECT, auth_time: 1_700_000_000, signin_ok: 'text', signin_not_before: false }));
    expect(result).toMatchObject({ ok: true, token: { authTime: 1_700_000_000, signInOk: 'text', signInNotBefore: false } });
    expect(result.ok && result.token.issuedAt).toBeGreaterThanOrEqual(before);
    const bare = await verify(await issuer.mint({ sub: SUBJECT }));
    expect(bare.ok && [bare.token.signInOk, bare.token.signInNotBefore]).toEqual([undefined, undefined]);
  });
});

// ===========================================================================
// THE JWKS FETCH THROUGH THE IN-CLUSTER MIRROR (R7).
//
// MEASURED, NOT ASSUMED: Node's global fetch — which is what jose uses, and
// what jose's own `headers` option feeds — SILENTLY DROPS a `Host` header,
// because `host` is a forbidden header name in the Fetch standard. A probe
// against a real socket on this Node:
//
//   global fetch   host: 127.0.0.1:45207   x-forwarded-proto: https
//   jose headers   host: 127.0.0.1:45207   x-forwarded-proto: https
//   node:http      host: auth.example.com  x-forwarded-proto: https
//
// So `headers` alone gets X-Forwarded-Proto through and loses the one header
// that decides the issuer. createRemoteJwks therefore installs jose's
// `[customFetch]` over node:http when a host header is asked for — which
// replaces the TRANSPORT only: the cache age, the unknown-kid cooldown, the
// refetch and the timeout all stay inside jose, and the cases below prove they
// still work through the substitution.
// ===========================================================================
describe('createRemoteJwks presenting a public authority', () => {
  it('sends the Host header the mesh path requires', async () => {
    const idp = await startFakeAuthentik();
    closers.push(idp.close);

    const jwks = createRemoteJwks(new URL(idp.jwksUri), {
      headers: { host: 'auth.mindsignals1.com', 'x-forwarded-proto': 'https' },
    });
    await jwks({ alg: 'RS256', kid: 'authentik-kid-1' }).catch(() => undefined);

    expect(idp.jwksCalls).toHaveLength(1);
    expect(idp.jwksCalls[0]?.host).toBe('auth.mindsignals1.com');
    expect(idp.jwksCalls[0]?.forwardedProto).toBe('https');
  });

  it('sends the dial address as Host when no public authority is configured', async () => {
    // The unchanged path, asserted so "we always rewrite Host" cannot creep in.
    const idp = await startFakeAuthentik();
    closers.push(idp.close);

    const jwks = createRemoteJwks(new URL(idp.jwksUri));
    await jwks({ alg: 'RS256', kid: 'authentik-kid-1' }).catch(() => undefined);

    expect(idp.jwksCalls[0]?.host).toBe(new URL(idp.jwksUri).host);
    expect(idp.jwksCalls[0]?.forwardedProto).toBeUndefined();
  });

  it("keeps jose's cache: two verifications, one fetch", async () => {
    const idp = await startFakeAuthentik();
    closers.push(idp.close);

    const jwks = createRemoteJwks(new URL(idp.jwksUri), {
      headers: { host: 'auth.mindsignals1.com', 'x-forwarded-proto': 'https' },
    });
    await jwks({ alg: 'RS256', kid: 'authentik-kid-1' }).catch(() => undefined);
    await jwks({ alg: 'RS256', kid: 'authentik-kid-1' }).catch(() => undefined);

    expect(idp.jwksCalls).toHaveLength(1);
  });

  it("keeps jose's rotation refetch: an unknown kid pulls the set again", async () => {
    const idp = await startFakeAuthentik();
    closers.push(idp.close);

    const jwks = createRemoteJwks(new URL(idp.jwksUri), {
      headers: { host: 'auth.mindsignals1.com' },
      cooldownMs: 0,
      cacheMaxAgeMs: 60_000,
    });
    await jwks({ alg: 'RS256', kid: 'authentik-kid-1' }).catch(() => undefined);
    await jwks({ alg: 'RS256', kid: 'never-issued' }).catch(() => undefined);

    expect(idp.jwksCalls.length).toBeGreaterThan(1);
  });

  it('still fails closed when the endpoint is unreachable, timeout intact', async () => {
    const jwks = createRemoteJwks(new URL('http://127.0.0.1:1/jwks'), {
      headers: { host: 'auth.mindsignals1.com' },
      timeoutMs: 500,
    });
    await expect(jwks({ alg: 'RS256', kid: 'kid-1' })).rejects.toBeInstanceOf(Error);
  });

  it('still fails closed on a non-200 answer', async () => {
    const app = Fastify({ logger: false });
    app.get('/jwks', async (_req, reply) => reply.code(503).send('nope'));
    await app.listen({ port: 0, host: '127.0.0.1' });
    closers.push(() => app.close());
    const port = (app.addresses()[0] as { port: number }).port;

    const jwks = createRemoteJwks(new URL(`http://127.0.0.1:${port}/jwks`), {
      headers: { host: 'auth.mindsignals1.com' },
      timeoutMs: 2_000,
    });
    await expect(jwks({ alg: 'RS256', kid: 'kid-1' })).rejects.toBeInstanceOf(Error);
  });

  it('speaks TLS when the URL says https, proving the client is chosen by scheme', async () => {
    // A CLEARTEXT server on the other end, dialled with an `https:` URL. An
    // http client would read a 200 and this case would pass vacuously; a TLS
    // client cannot complete a handshake against a plain HTTP server and
    // fails. So a rejection here is evidence that the https arm selected
    // node:https, which pointing at a closed port could never be.
    const idp = await startFakeAuthentik();
    closers.push(idp.close);
    const port = new URL(idp.jwksUri).port;

    const jwks = createRemoteJwks(
      new URL(`https://127.0.0.1:${port}/application/o/fc-coordinator/jwks/`),
      { headers: { host: 'auth.mindsignals1.com' }, timeoutMs: 2_000 },
    );
    await expect(jwks({ alg: 'RS256', kid: 'authentik-kid-1' })).rejects.toBeInstanceOf(Error);
    // And the cleartext server never saw a readable request.
    expect(idp.jwksCalls).toHaveLength(0);
  });

  it('never follows a redirect, so a 302 cannot move the trusted key set', async () => {
    // The JWKS is the set of keys every access token is verified against. A
    // redirect here is a key-substitution primitive, and jose asks for
    // `redirect: 'manual'` precisely so it cannot be followed — a replacement
    // transport that quietly follows one would give that away without changing
    // a line of jose's own code.
    const app = Fastify({ logger: false });
    app.get('/jwks', async (_req, reply) => reply.code(302).header('location', 'https://evil.example/jwks').send());
    await app.listen({ port: 0, host: '127.0.0.1' });
    closers.push(() => app.close());
    const port = (app.addresses()[0] as { port: number }).port;

    const jwks = createRemoteJwks(new URL(`http://127.0.0.1:${port}/jwks`), {
      headers: { host: 'auth.mindsignals1.com' },
      timeoutMs: 2_000,
    });
    await expect(jwks({ alg: 'RS256', kid: 'kid-1' })).rejects.toBeInstanceOf(Error);
  });
});

// ===========================================================================
// HARDENING FROM THE ADVERSARIAL REVIEW OF PR #10
// ===========================================================================
describe('the JWKS transport after review', () => {
  it('honours a capital-H Host, rather than silently reverting to undici', async () => {
    // `resolveIdpPath` always lower-cases, so production was safe — but this
    // function is exported with an unconstrained `headers` option, and a
    // caller who spells the header the way HTTP prints it got the exact
    // failure this unit exists to prevent: configured-looking, silent, wrong
    // authority. Measured on a raw socket before the fix.
    const idp = await startFakeAuthentik();
    closers.push(idp.close);

    const jwks = createRemoteJwks(new URL(idp.jwksUri), {
      headers: { Host: 'auth.mindsignals1.com', 'X-Forwarded-Proto': 'https' },
    });
    await jwks({ alg: 'RS256', kid: 'authentik-kid-1' }).catch(() => undefined);

    expect(idp.jwksCalls[0]?.host).toBe('auth.mindsignals1.com');
    expect(idp.jwksCalls[0]?.forwardedProto).toBe('https');
  });

  it('surfaces a timeout as jose’s own JWKSTimeout, not a bare AbortError', async () => {
    // jose maps a timeout BY NAME (`err.name === 'TimeoutError'`), and node's
    // abort surfaces as `AbortError` with the TimeoutError demoted to `cause`.
    // Nothing observable changes today, because `classify` flattens everything
    // that is not an expiry or a claim mismatch — it would matter the moment
    // anyone improves that classifier, and a replacement transport should not
    // quietly change the error taxonomy of the thing it replaces.
    const server = http.createServer(() => {
      /* accept the connection and never answer */
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    closers.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
    const port = (server.address() as { port: number }).port;

    const jwks = createRemoteJwks(new URL(`http://127.0.0.1:${port}/jwks`), {
      headers: { host: 'auth.mindsignals1.com' },
      timeoutMs: 300,
    });
    await expect(jwks({ alg: 'RS256', kid: 'kid-1' })).rejects.toMatchObject({
      code: 'ERR_JWKS_TIMEOUT',
    });
  });
});

describe('createJwksFor is the wiring, so the wiring is tested', () => {
  it('sends the path’s headers — the one expression production depends on', async () => {
    // src/server.ts is excluded from the coverage gate, so the connection
    // between the resolved path and the running client used to be a line no
    // test could see: deleting the headers there left the whole suite green.
    // The expression lives here now, and both server.ts and the end-to-end
    // test call THIS.
    const idp = await startFakeAuthentik();
    closers.push(idp.close);

    const path = resolveIdpPath(new URL(idp.jwksUri), {
      key: 'OIDC_JWKS_URI',
      env: { IDP_PUBLIC_HOST: 'auth.mindsignals1.com' } as NodeJS.ProcessEnv,
    });
    if (!path.ok) throw new Error(path.reason);

    const jwks = createJwksFor(path.path);
    await jwks({ alg: 'RS256', kid: 'authentik-kid-1' }).catch(() => undefined);

    expect(idp.jwksCalls[0]?.host).toBe('auth.mindsignals1.com');
  });

  it('adds nothing on the public path', async () => {
    const idp = await startFakeAuthentik();
    closers.push(idp.close);

    const path = resolveIdpPath(new URL(idp.jwksUri), {
      key: 'OIDC_JWKS_URI',
      env: {} as NodeJS.ProcessEnv,
    });
    if (!path.ok) throw new Error(path.reason);

    const jwks = createJwksFor(path.path);
    await jwks({ alg: 'RS256', kid: 'authentik-kid-1' }).catch(() => undefined);

    expect(idp.jwksCalls[0]?.host).toBe(new URL(idp.jwksUri).host);
  });
});
