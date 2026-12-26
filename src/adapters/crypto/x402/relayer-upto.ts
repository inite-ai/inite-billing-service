import { encodeFunctionData, parseSignature, type Hex, type PublicClient } from 'viem';
import { X402Error, usdcAddress } from './protocol';
import {
  ERC20_ALLOWANCE_ABI,
  PERMIT2_ABI,
  PERMIT2_ADDRESS,
  SponsoredPermit,
  UPTO_PROXY_ABI,
  UPTO_PROXY_ADDRESS,
  UptoPayment,
  permitTypedData,
  uptoTypedData,
} from './upto';
import { USDC_ABI } from './usdc-abi';

/**
 * What the relayer checks and builds for the `upto` scheme: a Permit2
 * authorization for a maximum, settled through the x402 proxy for what was
 * used. Reads of the chain and call data only; sending is the relayer's.
 */
export class UptoChecks {
  constructor(
    private readonly client: PublicClient,
    /** `Relayer.simulate`: the call run as the chain would run it. */
    private readonly simulate: (to: `0x${string}`, data: Hex) => Promise<void>,
  ) {}

  /**
   * The same for an `upto` payment: signature, an unused Permit2 nonce, the
   * payer's leave for Permit2 to spend, and the balance for the whole maximum.
   */
  async verifyUpto(payment: UptoPayment): Promise<void> {
    const valid = await this.client
      .verifyTypedData({
        address: payment.from,
        signature: payment.signature,
        blockTag: 'latest',
        ...uptoTypedData(payment),
      } as any)
      .catch(() => false);
    if (!valid)
      throw new X402Error(
        'invalid_permit2_signature',
        'The signature does not match the authorization',
      );

    const word = await this.client.readContract({
      address: PERMIT2_ADDRESS,
      abi: PERMIT2_ABI,
      functionName: 'nonceBitmap',
      args: [payment.from, payment.nonce >> 8n],
    });
    if ((word >> (payment.nonce & 0xffn)) & 1n) {
      throw new X402Error('authorization_used', 'This authorization was already used');
    }
    const allowance = await this.client.readContract({
      address: usdcAddress(),
      abi: ERC20_ALLOWANCE_ABI,
      functionName: 'allowance',
      args: [payment.from, PERMIT2_ADDRESS],
    });
    if (allowance < payment.max) {
      if (!payment.permit) {
        throw new X402Error(
          'permit2_allowance_required',
          'The payer has not approved Permit2 to spend this much USDC, and sent no EIP-2612 permit for it',
        );
      }
      await this.verifyPermit(payment.permit);
    }
    const balance = await this.client.readContract({
      address: usdcAddress(),
      abi: USDC_ABI,
      functionName: 'balanceOf',
      args: [payment.from],
    });
    if (balance < payment.max)
      throw new X402Error('insufficient_funds', 'The payer does not hold enough USDC');
    // For the whole maximum, as x402 has a facilitator verify: what settles
    // for that settles for anything less.
    await this.simulate(UPTO_PROXY_ADDRESS, await this.uptoData(payment, payment.max));
  }

  /** Whether an `upto` nonce was spent on chain, by us or by anyone. */
  async uptoUsed(payer: `0x${string}`, nonce: bigint): Promise<boolean> {
    const word = await this.client.readContract({
      address: PERMIT2_ADDRESS,
      abi: PERMIT2_ABI,
      functionName: 'nonceBitmap',
      args: [payer, nonce >> 8n],
    });
    return ((word >> (nonce & 0xffn)) & 1n) === 1n;
  }

  /**
   * A signed leave for Permit2 that the chain does not have yet: it must be
   * the owner's signature, over the nonce the token expects next. A stale
   * nonce is the usual way such a leave is dead: the owner signed another
   * permit since.
   */
  private async verifyPermit(permit: SponsoredPermit): Promise<void> {
    const valid = await this.client
      .verifyTypedData({
        address: permit.owner,
        signature: permit.signature,
        blockTag: 'latest',
        ...permitTypedData(permit),
      } as any)
      .catch(() => false);
    if (!valid) {
      throw new X402Error(
        'invalid_eip2612_permit',
        'The EIP-2612 permit is not signed by the payer',
      );
    }
    const next = await this.client.readContract({
      address: usdcAddress(),
      abi: ERC20_ALLOWANCE_ABI,
      functionName: 'nonces',
      args: [permit.owner],
    });
    if (next !== permit.nonce) {
      throw new X402Error(
        'invalid_eip2612_permit',
        `The EIP-2612 permit is signed over nonce ${permit.nonce}, the token expects ${next}`,
      );
    }
  }

  /**
   * The proxy call that settles `amount` of an `upto` payment. The payer's
   * signed leave for Permit2 goes with it only when the chain has none that
   * covers the payment.
   */
  async uptoData(payment: UptoPayment, amount: bigint): Promise<Hex> {
    const settle = [
      {
        permitted: { token: payment.token, amount: payment.max },
        nonce: payment.nonce,
        deadline: payment.deadline,
      },
      amount,
      payment.from,
      { to: payment.to, facilitator: payment.facilitator, validAfter: payment.validAfter },
      payment.signature,
    ] as const;
    const permit = payment.permit;
    const sponsor =
      permit !== undefined &&
      (await this.client.readContract({
        address: usdcAddress(),
        abi: ERC20_ALLOWANCE_ABI,
        functionName: 'allowance',
        args: [payment.from, PERMIT2_ADDRESS],
      })) < payment.max;
    let data: Hex;
    if (sponsor && permit) {
      const { r, s, v, yParity } = parseSignature(permit.signature);
      data = encodeFunctionData({
        abi: UPTO_PROXY_ABI,
        functionName: 'settleWithPermit',
        args: [
          {
            value: permit.value,
            deadline: permit.deadline,
            r,
            s,
            v: Number(v ?? BigInt(27 + yParity)),
          },
          ...settle,
        ],
      });
    } else {
      data = encodeFunctionData({ abi: UPTO_PROXY_ABI, functionName: 'settle', args: settle });
    }
    return data;
  }
}
