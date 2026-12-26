import { BadRequestException } from '@nestjs/common';
import { getAddress, isAddress, parseUnits } from 'viem';
import { usdcAddress } from '../adapters/crypto/x402/protocol';

/**
 * What a person types to withdraw, checked: where to, how much, and the
 * passkey stamp that approves it. Each throws the 400 the person is shown.
 */
export const USDC_DECIMALS = 6;
const MIN_WITHDRAWAL = parseUnits('0.01', USDC_DECIMALS);

/** A recipient that can receive USDC: an address, not the wallet itself, not the token contract. */
export function recipient(input: string, own: string): `0x${string}` {
  const text = String(input ?? '').trim();
  if (!isAddress(text, { strict: false })) {
    throw new BadRequestException('The recipient is not a Base address (0x…)');
  }
  const to = getAddress(text);
  if (BigInt(to) === 0n || to === getAddress(usdcAddress())) {
    throw new BadRequestException('USDC sent to this address would be lost');
  }
  if (to === getAddress(own)) throw new BadRequestException('This is the wallet’s own address');
  return to;
}

export function amountRaw(input: string): bigint {
  const text = String(input ?? '').trim();
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(text)) {
    throw new BadRequestException('The amount is in USDC, up to six decimals');
  }
  const value = parseUnits(text, USDC_DECIMALS);
  if (value < MIN_WITHDRAWAL) throw new BadRequestException('The least to withdraw is 0.01 USDC');
  return value;
}

/** A passkey stamp as Turnkey's WebauthnStamper makes it: JSON with four base64url fields. */
export function checkStamp(stamp: string): void {
  let parsed: any;
  try {
    parsed = typeof stamp === 'string' && stamp.length < 8_192 ? JSON.parse(stamp) : null;
  } catch {
    parsed = null;
  }
  const fields = ['credentialId', 'authenticatorData', 'clientDataJson', 'signature'];
  if (!parsed || !fields.every((f) => typeof parsed[f] === 'string' && parsed[f].length > 0)) {
    throw new BadRequestException('A passkey stamp is required');
  }
}
