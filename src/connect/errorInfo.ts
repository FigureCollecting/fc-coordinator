// google.rpc.ErrorInfo, the (domain, reason) pair a contract names beside a status code. Encoded and
// decoded by hand: no google.rpc descriptors ship in @bufbuild/protobuf. An error of the spine is
// never passed on with its own detail; the pair is rebuilt from our constant, so no metadata rides along.
import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import type { ConnectError } from '@connectrpc/connect';

const ERROR_INFO_TYPE = 'google.rpc.ErrorInfo';

export interface ErrorInfo {
  reason: string;
  domain: string;
}

/** google.rpc.ErrorInfo's reason (1) and domain (2), read by hand; null when the bytes do not decode. */
function readErrorInfo(bytes: Uint8Array): ErrorInfo | null {
  try {
    const reader = new BinaryReader(bytes);
    const info = { reason: '', domain: '' };
    while (reader.pos < reader.len) {
      const [field, wireType] = reader.tag();
      if (field === 1) info.reason = reader.string();
      else if (field === 2) info.domain = reader.string();
      else reader.skip(wireType);
    }
    return info;
  } catch {
    return null;
  }
}

/** Whether the error carries exactly this pair. */
export const hasErrorInfo = (err: ConnectError, want: ErrorInfo): boolean =>
  err.details.some((detail) => {
    if (!('type' in detail) || detail.type !== ERROR_INFO_TYPE) return false;
    const info = readErrorInfo(detail.value);
    return info?.reason === want.reason && info.domain === want.domain;
  });

/** The same error with the pair attached. */
export function withErrorInfo(err: ConnectError, { reason, domain }: ErrorInfo): ConnectError {
  err.details.push({
    type: ERROR_INFO_TYPE,
    value: new BinaryWriter().tag(1, WireType.LengthDelimited).string(reason).tag(2, WireType.LengthDelimited).string(domain).finish(),
  });
  return err;
}
