import { X402_NETWORK } from '../adapters/crypto/x402/protocol';
import { PayeeDidError, isPayeeOf } from './payee-did';

/**
 * Why an agent's payment was not made, and the one check both kinds of agent
 * wallet share before paying: that the address a site names belongs to the
 * agent the payer meant to pay.
 */

/**
 * The payer named who it means to pay: the address in the terms must be one
 * that DID published. A DID that cannot be read refuses the payment too:
 * the check was asked for, and an unreadable document proves nothing.
 */
export async function assertPayee(
  payeeDid: string | undefined,
  payTo: string,
  refuse: (reason: string, message: string) => never,
): Promise<void> {
  if (payeeDid === undefined) return;
  let listed: boolean;
  try {
    listed = await isPayeeOf(payeeDid, payTo, X402_NETWORK);
  } catch (error) {
    if (error instanceof PayeeDidError) {
      return refuse('payee_unverified', `${payeeDid} could not be checked: ${error.message}`);
    }
    throw error;
  }
  if (!listed) {
    refuse(
      'payee_address_mismatch',
      `The site asks to pay ${payTo}, which ${payeeDid} does not list among its payment addresses`,
    );
  }
}

/** Thrown with an answer for the agent: why nothing was paid. */
export class PaymentRefused extends Error {
  constructor(
    readonly reason: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
