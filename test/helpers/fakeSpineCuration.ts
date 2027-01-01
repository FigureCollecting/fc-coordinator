// A stand-in for the spine's curation.v1 SpineCuration: gRPC over cleartext h2c and nothing else, as
// fakeSpineRead.ts. It records every call as it came off the wire and answers with what the test says.
import * as http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import type { ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import {
  HeightOrigin,
  HeightRecordSchema,
  SpineCuration,
  type GetHeightRequest,
  type HeightRecord,
  type SetHeightRequest,
  type UndoHeightRequest,
} from '@figurecollecting/ingest-contract/curation';

export type CurationCall =
  | { method: 'GetHeight'; request: GetHeightRequest; headers: Headers }
  | { method: 'SetHeight'; request: SetHeightRequest; headers: Headers }
  | { method: 'UndoHeight'; request: UndoHeightRequest; headers: Headers };

export type RecordInit = MessageInitShape<typeof HeightRecordSchema>;

export const STATE = 'a'.repeat(64);

/** A corrected height of 245 mm with a change that can be undone, unless told otherwise. */
export const heightRecord = (headId: string, over: RecordInit = {}): HeightRecord =>
  create(HeightRecordSchema, { headId, heightMm: 245, origin: HeightOrigin.CORRECTED, state: STATE, ...over });

export interface FakeSpineCuration {
  baseUrl: string;
  calls: CurationCall[];
  contentTypes: (string | undefined)[];
  close: () => Promise<void>;
}

export async function startFakeSpineCuration(answer: (call: CurationCall) => HeightRecord | Promise<HeightRecord>): Promise<FakeSpineCuration> {
  const calls: CurationCall[] = [];
  const contentTypes: (string | undefined)[] = [];
  const take = (call: CurationCall): HeightRecord | Promise<HeightRecord> => {
    calls.push(call);
    return answer(call);
  };
  const routes = (router: ConnectRouter): void => {
    router.service(SpineCuration, {
      getHeight: (request, ctx) => take({ method: 'GetHeight', request, headers: ctx.requestHeader }),
      setHeight: (request, ctx) => take({ method: 'SetHeight', request, headers: ctx.requestHeader }),
      undoHeight: (request, ctx) => take({ method: 'UndoHeight', request, headers: ctx.requestHeader }),
    });
  };
  const adapter = connectNodeAdapter({ routes, connect: false, grpcWeb: false });
  const server = http2.createServer((req, res) => {
    contentTypes.push(req.headers['content-type']);
    adapter(req, res);
  });
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (s) => {
    sessions.add(s);
    s.once('close', () => sessions.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    contentTypes,
    close: async () => {
      for (const s of sessions) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
