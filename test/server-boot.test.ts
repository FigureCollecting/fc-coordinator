// The entrypoint run as a process, for the issuer wiring server.ts holds: it is outside the
// coverage gate, so without this a boot line or a verifier that lost an issuer leaves the suite green.
// No database is reached: the pool connects on first query, and the demand sweep is off.
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { TEST_ORIGIN, makeDeviceKey, makeIssuer, makeProof, serveJwks } from './helpers/auth.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OLD = 'https://auth.mindsignals1.com/application/o/fc-coordinator/';
const NEW = 'https://login.figurecollecting.com/application/o/fc-coordinator/';

let closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers) await close();
  closers = [];
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Start src/server.ts and wait until it listens or exits. */
async function boot(env: Record<string, string>) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: REPO,
    env: {
      PATH: process.env['PATH'],
      COORDINATOR_HOST: '127.0.0.1',
      COORDINATOR_PORT: String(port),
      COORDINATOR_ROUTE_PREFIX: '',
      COORDINATOR_PUBLIC_ORIGIN: TEST_ORIGIN,
      DEMAND_TOPUP_EVERY_MS: '0',
      PGHOST: '127.0.0.1',
      PGPORT: '1',
      ...env,
    },
  });
  let out = '';
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  const listening = new Promise<'listening'>((resolve) => {
    const read = (chunk: Buffer): void => {
      out += chunk.toString('utf8');
      if (out.includes('Server listening')) resolve('listening');
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
  });
  closers.push(async () => {
    child.kill('SIGKILL');
    await exited;
  });
  const state = await Promise.race([listening, exited]);
  return { state, out: () => out, base: `http://127.0.0.1:${port}` };
}

describe('the process entrypoint', () => {
  it.each([
    ['one issuer', OLD, [OLD]],
    ['two issuers', `${OLD},${NEW}`, [OLD, NEW]],
  ])('names %s on the boot line and verifies with exactly those', async (_label, configured, accepted) => {
    const issuer = await makeIssuer();
    const jwks = await serveJwks(issuer.jwksBody);
    closers.push(() => jwks.close());
    const server = await boot({
      OIDC_ISSUER: configured,
      OIDC_AUDIENCE: issuer.audience,
      OIDC_JWKS_URI: jwks.url.href,
    });
    expect(server.state, server.out()).toBe('listening');

    const line = server
      .out()
      .split('\n')
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l['msg'] === 'coordinator starting');
    expect(line?.['oidc_issuers']).toBe(configured);

    // An accepted token gets past the identity check to the nonce challenge; a refused one does not.
    // The enrolment route, because it is challenged before any device lookup.
    const key = await makeDeviceKey();
    for (const iss of [OLD, NEW, 'https://third.test.invalid/']) {
      const accessToken = await issuer.mint({}, { issuer: iss });
      const proof = await makeProof(key, { htm: 'POST', htu: `${TEST_ORIGIN}/auth/devices`, accessToken });
      const res = await fetch(`${server.base}/auth/devices`, {
        method: 'POST',
        headers: { authorization: `DPoP ${accessToken}`, dpop: proof },
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate'), iss).toContain(
        accepted.includes(iss) ? 'error="use_dpop_nonce"' : 'error="invalid_token"',
      );
    }
  });

  it('exits before it listens when OIDC_ISSUER is malformed', async () => {
    const server = await boot({
      OIDC_ISSUER: `${OLD},${OLD}`,
      OIDC_AUDIENCE: 'fc-coordinator',
      OIDC_JWKS_URI: 'http://127.0.0.1:1/jwks',
    });
    expect(server.state).toBe(1);
    expect(server.out()).toContain('OIDC_ISSUER names the same issuer more than once');
  });
});
