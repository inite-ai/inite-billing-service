import {
  createPublicClient,
  encodeFunctionData,
  http,
  serializeTransaction,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { base } from 'viem/chains';
import { CHAINS } from '../chains';
import { DecodedPayment, X402Error, typedData, usdcAddress } from './protocol';
import { UptoChecks } from './relayer-upto';
import { RelayerSigner } from './signer';
import { UPTO_PROXY_ADDRESS, UptoPayment } from './upto';
import { AUTHORIZATION_USED, TRANSFER, USDC_ABI } from './usdc-abi';

export { TRANSFER_WITH_AUTHORIZATION_SELECTOR, USDC_ABI } from './usdc-abi';

/**
 * How far back a settlement somebody else sent is looked for: about three
 * hours of Base blocks, far past the two minutes a call's payment is valid.
 */
export const LANDED_LOOKBACK_BLOCKS = 5_000n;
const topicOf = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;

export interface RelayerLimits {
  /** Refuse to settle while the network asks more than this per gas. */
  maxFeePerGasWei: bigint;
  /** The most one settlement may cost in fees. */
  maxTxCostWei: bigint;
  /** The most all settlements may cost in fees over 24 hours. */
  dailyBudgetWei: bigint;
}

/** Gas of an ordinary settlement, to tell before the work whether the budget has room for one. */
const TYPICAL_SETTLE_GAS = 150_000n;

export const DEFAULT_LIMITS: RelayerLimits = {
  // Base usually charges a few thousandths of a gwei; 0.5 gwei is a fee spike.
  maxFeePerGasWei: 500_000_000n,
  // ~90k gas at the cap: well under a dollar.
  maxTxCostWei: 100_000_000_000_000n,
  // 0.003 ETH a day — thousands of ordinary settlements.
  dailyBudgetWei: 3_000_000_000_000_000n,
};

export function baseClient(rpcUrl?: string): PublicClient {
  return createPublicClient({
    chain: base,
    transport: http(rpcUrl || CHAINS.BASE.evm!.rpcUrl, { timeout: 15_000 }),
  }) as PublicClient;
}

/**
 * Puts a checked x402 authorization on chain.
 *
 * Nothing is sent that the chain would refuse: the signature is checked
 * (smart-wallet signatures included), the authorization must be unused, the
 * payer must hold the amount, and the call is simulated first — a USDC
 * blacklist or pause shows up there, not as a reverted transaction we paid
 * for. Fees are capped per transaction and per day.
 *
 * The caller serializes calls to {@link send}: the relayer's account nonce is
 * read fresh each time, so two concurrent sends would collide.
 */
export class Relayer {
  constructor(
    private readonly signer: RelayerSigner,
    private readonly client: PublicClient,
    private readonly limits: RelayerLimits = DEFAULT_LIMITS,
  ) {}

  /** The checks and call data of the `upto` scheme (`relayer-upto.ts`). */
  private readonly upto = new UptoChecks(this.client, (to, data) => this.simulate(to, data));

  get address() {
    return this.signer.address;
  }

  /** Whether the authorization was already used on chain — by us or by anyone who saw it. */
  async used(payment: DecodedPayment): Promise<boolean> {
    return this.client.readContract({
      address: usdcAddress(),
      abi: USDC_ABI,
      functionName: 'authorizationState',
      args: [payment.authorization.from, payment.authorization.nonce],
    });
  }

  /** Whether the payer signed this authorization. */
  signed(payment: DecodedPayment): Promise<boolean> {
    return this.client
      .verifyTypedData({
        address: payment.authorization.from,
        signature: payment.signature,
        blockTag: 'latest',
        ...typedData(payment.authorization),
      })
      .catch(() => false);
  }

  /**
   * The transaction that spent this authorization, when it is on chain and
   * moved the signed amount from the payer to the payee. An `exact`
   * authorization is settled by whoever broadcasts it, so that need not have
   * been us. Null when the nonce is unused, was cancelled (the token reports a
   * cancelled nonce as used too, and logs something else), is older than
   * {@link LANDED_LOOKBACK_BLOCKS}, or the node did not answer.
   */
  landed(payment: DecodedPayment): Promise<Hex | null> {
    return this.landedTransfer(payment.authorization);
  }

  /**
   * The same from the four facts of an authorization that the chain logs: who
   * signed it, to whom, how much, and its nonce. A claim's row has these and
   * no signature, so a claim can be looked up without the payment it was for.
   */
  async landedTransfer(a: {
    from: `0x${string}`;
    to: `0x${string}`;
    value: bigint;
    nonce: `0x${string}`;
  }): Promise<Hex | null> {
    try {
      const tip = await this.client.getBlockNumber();
      const logs = await this.client.request({
        method: 'eth_getLogs',
        params: [
          {
            address: usdcAddress(),
            fromBlock: `0x${(tip > LANDED_LOOKBACK_BLOCKS ? tip - LANDED_LOOKBACK_BLOCKS : 0n).toString(16)}`,
            toBlock: `0x${tip.toString(16)}`,
            topics: [AUTHORIZATION_USED, topicOf(a.from) as Hex, a.nonce],
          },
        ],
      } as any);
      const hash = (logs as any[])[0]?.transactionHash as Hex | undefined;
      if (!hash) return null;
      const receipt = await this.client.getTransactionReceipt({ hash });
      if (receipt.status !== 'success') return null;
      const usdc = usdcAddress().toLowerCase();
      const paid = receipt.logs.some(
        (log) =>
          log.address.toLowerCase() === usdc &&
          log.topics[0] === TRANSFER &&
          log.topics[1]?.toLowerCase() === topicOf(a.from) &&
          log.topics[2]?.toLowerCase() === topicOf(a.to) &&
          BigInt(log.data) === a.value,
      );
      return paid ? hash : null;
    } catch {
      return null;
    }
  }

  /** Signature, unused nonce, balance. Throws {@link X402Error} on the first that fails. */
  async verify(payment: DecodedPayment): Promise<void> {
    const a = payment.authorization;
    const valid = await this.client
      .verifyTypedData({
        address: a.from,
        signature: payment.signature,
        blockTag: 'latest',
        ...typedData(a),
      })
      .catch(() => false);
    if (!valid)
      throw new X402Error('invalid_signature', 'The signature does not match the authorization');

    if (await this.used(payment)) {
      throw new X402Error('authorization_used', 'This authorization was already used');
    }
    const balance = await this.client.readContract({
      address: usdcAddress(),
      abi: USDC_ABI,
      functionName: 'balanceOf',
      args: [a.from],
    });
    if (balance < a.value)
      throw new X402Error('insufficient_funds', 'The payer does not hold enough USDC');
  }

  /**
   * {@link verify}, and the transfer run as the chain would run it. For a
   * payment that is settled only after the work it pays for: an order or a
   * withdrawal is sent at once, and learns the same from the send itself.
   */
  async verifyBeforeWork(payment: DecodedPayment): Promise<void> {
    await this.verify(payment);
    await this.simulate(usdcAddress(), this.transferData(payment));
  }

  private transferData(payment: DecodedPayment): Hex {
    const a = payment.authorization;
    return encodeFunctionData({
      abi: USDC_ABI,
      functionName: 'transferWithAuthorization',
      args: [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, payment.signature],
    });
  }

  /**
   * Run the settlement as the chain would, without sending it. What only the
   * chain knows shows up here and not after the paid work was done: a payer
   * or payee the token has blacklisted, a paused token, a signature the
   * contract reads differently from us, a permit that is no longer good.
   */
  private async simulate(to: `0x${string}`, data: Hex): Promise<void> {
    try {
      await this.client.call({ account: this.signer.address, to, data });
    } catch (error: any) {
      throw new X402Error(
        'settlement_would_fail',
        `The payment would be refused on chain: ${error?.shortMessage ?? error?.message}`,
      );
    }
  }

  /**
   * Can a settlement go out now? Asked before the work a payment is for:
   * with fees above the cap or today's budget spent, the work would be done
   * and the payment for it never sent.
   */
  async assertCanSend(spentToday: bigint): Promise<void> {
    const fees = await this.client.estimateFeesPerGas();
    if (fees.maxFeePerGas > this.limits.maxFeePerGasWei) {
      throw new X402Error(
        'network_busy',
        'Network fees are unusually high right now; try again in a few minutes',
      );
    }
    if (spentToday + TYPICAL_SETTLE_GAS * fees.maxFeePerGas > this.limits.dailyBudgetWei) {
      throw new X402Error('fee_budget_exhausted', 'x402 settlement is paused for now');
    }
  }

  /**
   * Simulate, price, sign and broadcast. `spentToday` is what settlements
   * have cost in fees over the last 24 hours.
   */
  async send(
    payment: DecodedPayment,
    spentToday: bigint,
  ): Promise<{ hash: Hex; maxCostWei: bigint }> {
    return this.broadcast(usdcAddress(), this.transferData(payment), spentToday);
  }
  /**
   * The same for an `upto` payment: signature, an unused Permit2 nonce, the
   * payer's leave for Permit2 to spend, and the balance for the whole maximum.
   */
  async verifyUpto(payment: UptoPayment): Promise<void> {
    return this.upto.verifyUpto(payment);
  }

  /** Whether an `upto` nonce was spent on chain, by us or by anyone. */
  async uptoUsed(payer: `0x${string}`, nonce: bigint): Promise<boolean> {
    return this.upto.uptoUsed(payer, nonce);
  }

  /** Whether an EIP-3009 nonce was spent on chain. */
  exactUsed(payer: `0x${string}`, nonce: `0x${string}`): Promise<boolean> {
    return this.client.readContract({
      address: usdcAddress(),
      abi: USDC_ABI,
      functionName: 'authorizationState',
      args: [payer, nonce],
    });
  }
  /**
   * Settle an `upto` payment for `amount`, which the proxy refuses above the
   * signed maximum. The payer's signed leave for Permit2 goes with it only
   * when the chain has none that covers the payment: a leave already there is
   * the payer's own and may be larger, and a permit would overwrite it.
   */
  async sendUpto(
    payment: UptoPayment,
    amount: bigint,
    spentToday: bigint,
  ): Promise<{ hash: Hex; maxCostWei: bigint }> {
    if (amount > payment.max) {
      throw new X402Error(
        'invalid_upto_evm_payload_settlement_exceeds_amount',
        'The settlement is for more than was authorized',
      );
    }
    return this.broadcast(
      UPTO_PROXY_ADDRESS,
      await this.upto.uptoData(payment, amount),
      spentToday,
    );
  }

  /** Simulate, price, sign and broadcast one call. */
  private async broadcast(
    to: `0x${string}`,
    data: Hex,
    spentToday: bigint,
  ): Promise<{ hash: Hex; maxCostWei: bigint }> {
    let gas: bigint;
    try {
      gas = await this.client.estimateGas({ account: this.signer.address, to, data });
    } catch (error: any) {
      throw new X402Error(
        'settlement_would_fail',
        `The transfer would be refused on chain: ${error?.shortMessage ?? error?.message}`,
      );
    }
    gas = (gas * 12n) / 10n;

    const fees = await this.client.estimateFeesPerGas();
    if (fees.maxFeePerGas > this.limits.maxFeePerGasWei) {
      throw new X402Error(
        'network_busy',
        'Network fees are unusually high right now; try again in a few minutes',
      );
    }
    const maxCostWei = gas * fees.maxFeePerGas;
    if (
      maxCostWei > this.limits.maxTxCostWei ||
      spentToday + maxCostWei > this.limits.dailyBudgetWei
    ) {
      throw new X402Error(
        'fee_budget_exhausted',
        'x402 settlement is paused for now; pay the invoice by transfer instead',
      );
    }

    const nonce = await this.client.getTransactionCount({
      address: this.signer.address,
      blockTag: 'pending',
    });
    const unsigned = serializeTransaction({
      type: 'eip1559',
      chainId: CHAINS.BASE.evm!.chainId,
      nonce,
      to,
      data,
      gas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      value: 0n,
    });
    const signed = await this.signer.signTransaction(unsigned);
    const hash = await this.client.sendRawTransaction({ serializedTransaction: signed });
    return { hash, maxCostWei };
  }

  /** The receipt, or null if the transaction is not in a block within `timeoutMs`. */
  async receipt(hash: Hex, timeoutMs: number): Promise<TransactionReceipt | null> {
    try {
      return await this.client.waitForTransactionReceipt({
        hash,
        timeout: timeoutMs,
        pollingInterval: 1_000,
      });
    } catch {
      return null;
    }
  }
}
