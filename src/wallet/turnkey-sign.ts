/**
 * Signing in a Turnkey wallet: the one activity every INITE wallet, agent key
 * and the treasury use (sign a raw EIP-712 payload), and the signature put
 * together from Turnkey's answer. Who stamps the request differs by caller;
 * the request and the answer do not.
 */
export const SIGN_RAW_PAYLOAD_PATH = '/public/v1/submit/sign_raw_payload';

/**
 * The body of the request, as the string that is stamped. The order of the
 * members is part of it: a stamp is a signature over these exact bytes.
 */
export function signRawPayloadRequest(input: {
  organizationId: string;
  signWith: string;
  payload: string;
}): string {
  return JSON.stringify({
    type: 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2',
    timestampMs: String(Date.now()),
    organizationId: input.organizationId,
    parameters: {
      signWith: input.signWith,
      payload: input.payload,
      encoding: 'PAYLOAD_ENCODING_EIP712',
      hashFunction: 'HASH_FUNCTION_NO_OP',
    },
  });
}

/** Turnkey's r, s and v (yParity) as one 65-byte signature. */
export function joinSignature(result: { r?: string; s?: string; v?: string } | undefined) {
  const hex = (x: string | undefined) => (x ?? '').replace(/^0x/, '').padStart(64, '0');
  if (!result?.r || !result?.s || result.v === undefined) {
    throw new Error('Turnkey returned no signature');
  }
  const v = Number.parseInt(result.v, 16);
  const recovery = v === 0 || v === 27 ? '1b' : '1c';
  return `0x${hex(result.r)}${hex(result.s)}${recovery}` as `0x${string}`;
}
