// The coordinator's half of curation.v1 SpineCuration: one corrected height, set or taken back. gRPC
// over h2c like spineReadClient.ts, on a listener of its own (SPINE_CURATION_URL). One request per
// method, sent unedited, and the spine's record returned unedited.
//
// THE TIMES ARE FIXED HERE, NOT TAKEN FROM SPINE_READ_TIMEOUT_MS. A change can wait about 6 s for its
// row; a read's deadline would cut it off after it was written and leave the app not knowing.
//
// NOTHING IS REPEATED HERE. The app repeats, with the same request_id; a second place that did would
// multiply the time.
import { create } from '@bufbuild/protobuf';
import { createClient, type Client, type Interceptor } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import {
  GetHeightRequestSchema,
  SetHeightRequestSchema,
  SpineCuration,
  UndoHeightRequestSchema,
  type HeightRecord,
} from '@figurecollecting/ingest-contract/curation';
import { traceparentClientInterceptor } from '../connect/interceptors.js';

export const CHANGE_TIMEOUT_MS = 10_000;
export const GET_HEIGHT_TIMEOUT_MS = 5_000;

/** `actorSub` is the account id of the person who changes it: for the spine's table only, in no line, span or answer. */
export interface HeightWish {
  headId: string;
  heightMm: number;
  expectedState: string;
  requestId: string;
  actorSub: string;
}
export type UndoWish = Omit<HeightWish, 'heightMm'> & { changeId: string };

export class SpineCurationClient {
  private readonly client: Client<typeof SpineCuration>;

  constructor(baseUrl: string, interceptors: Interceptor[] = [traceparentClientInterceptor()]) {
    this.client = createClient(SpineCuration, createGrpcTransport({ baseUrl, interceptors }));
  }

  getHeight(headId: string): Promise<HeightRecord> {
    return this.client.getHeight(create(GetHeightRequestSchema, { headId }), { timeoutMs: GET_HEIGHT_TIMEOUT_MS });
  }

  setHeight(wish: HeightWish): Promise<HeightRecord> {
    return this.client.setHeight(create(SetHeightRequestSchema, wish), { timeoutMs: CHANGE_TIMEOUT_MS });
  }

  undoHeight(wish: UndoWish): Promise<HeightRecord> {
    return this.client.undoHeight(create(UndoHeightRequestSchema, wish), { timeoutMs: CHANGE_TIMEOUT_MS });
  }
}

/** From SPINE_CURATION_URL. Unset or blank: null, and nobody is offered the correction. */
export function createSpineCurationClientFromEnv(env: NodeJS.ProcessEnv = process.env): SpineCurationClient | null {
  const baseUrl = env.SPINE_CURATION_URL?.trim();
  return baseUrl === undefined || baseUrl === '' ? null : new SpineCurationClient(baseUrl);
}
