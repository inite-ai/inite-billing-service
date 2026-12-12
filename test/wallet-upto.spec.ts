import { getAddress, toHex, verifyTypedData, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeHeader, usdcAddress } from '../src/adapters/crypto/x402/protocol';
import {
  EIP2612_GAS_SPONSORING,
  PERMIT2_ADDRESS,
  UPTO_PROXY_ADDRESS,
  checkUpto,
  parseUptoPayment,
  permitTypedData,
  uptoTypedData,
} from '../src/adapters/crypto/x402/upto';
import { agentPolicies, agentPolicy } from '../src/wallet/agent-limits';
import {
  loadPlan,
  planUpto,
  storePlan,
  uptoHeader,
  uptoNonceUsed,
  uptoPayloads,
} from '../src/wallet/upto-pay';
import { X402ClientError, readTerms, settledAmount } from '../src/wallet/x402-client';

/**
 * An INITE wallet paying a price that is a maximum (x402 `upto`).
 *
 * What must hold: the wallet signs a maximum only where it was allowed to and
 * only to a seller that says who settles; it never signs a leave for Permit2
 * larger than the payment, or for a seller that will not carry it; an agent's
 * key in a person's wallet is held to the same limits as for an exact
 * payment; and what the wallet signs is what the receiving side of this same
 * codebase accepts.
 */
describe('a wallet paying a price that is a maximum', () => {
  const SELLER = getAddress('0x5555555555555555555555555555555555555555');
  const SETTLER = getAddress('0x3333333333333333333333333333333333333333');
  const wallet = privateKeyToAccount(generatePrivateKey());
  const NONCE = toHex(crypto.getRandomValues(new Uint8Array(32)));

  const entry = (scheme: string, extra: Record<string, unknown> = {}) => ({
    scheme,
    network: 'eip155:8453',
    amount: '20000',
    asset: usdcAddress(),
    payTo: SELLER,
    maxTimeoutSeconds: 120,
    extra: { name: 'USD Coin', version: '2', ...extra },
  });
  const answer = (accepts: unknown[], extensions?: Record<string, unknown>) => ({
    status: 402,
    headers: {
      'payment-required': encodeHeader({ x402Version: 2, accepts, extensions }),
    },
    body: '',
    truncated: false,
  });
  const chain = (state: { allowance: bigint; nonces?: bigint; bitmap?: bigint }) =>
    ({
      readContract: jest.fn(async ({ functionName }: any) =>
        functionName === 'allowance'
          ? state.allowance
          : functionName === 'nonces'
            ? (state.nonces ?? 0n)
            : (state.bitmap ?? 0n),
      ),
    }) as unknown as PublicClient;
  const upto = (sponsored = true) =>
    readTerms(
      answer(
        [entry('upto', { facilitatorAddress: SETTLER })],
        sponsored ? { [EIP2612_GAS_SPONSORING]: { info: { version: '1' } } } : undefined,
      ),
      { upto: true },
    );
  const window = () => {
    const now = BigInt(Math.floor(Date.now() / 1000));
    return { validAfter: now - 60n, deadline: now + 110n };
  };

  describe('reading the seller’s terms', () => {
    it('takes an exact price when the seller offers one, whatever else it offers', () => {
      const both = [entry('upto', { facilitatorAddress: SETTLER }), entry('exact')];
      expect(readTerms(answer(both), { upto: true }).scheme).toBe('exact');
      expect(readTerms(answer(both)).scheme).toBe('exact');
    });

    it('takes a maximum only where that is allowed, and says so where it is not', () => {
      const only = answer([entry('upto', { facilitatorAddress: SETTLER })]);
      expect(readTerms(only, { upto: true })).toMatchObject({
        scheme: 'upto',
        amount: 20_000n,
        payTo: SELLER,
        facilitator: SETTLER,
        sponsored: false,
      });
      expect(() => readTerms(only)).toThrow(/maximum/);
      expect(() => readTerms(only, { upto: false })).toThrow(X402ClientError);
    });

    it('does not sign a maximum for a seller that does not say who settles', () => {
      expect(() => readTerms(answer([entry('upto')]), { upto: true })).toThrow(/who settles/);
      expect(() =>
        readTerms(answer([entry('upto', { facilitatorAddress: 'nobody' })]), { upto: true }),
      ).toThrow(/who settles/);
    });

    it('knows a seller that carries the Permit2 approval, said either way', () => {
      expect(upto(true).sponsored).toBe(true);
      expect(upto(false).sponsored).toBe(false);
      const named = entry('upto', {
        facilitatorAddress: SETTLER,
        gasSponsoring: [EIP2612_GAS_SPONSORING],
      });
      expect(readTerms(answer([named]), { upto: true }).sponsored).toBe(true);
    });
  });

  describe('deciding what to sign', () => {
    const plan = (client: PublicClient, sponsored = true) =>
      planUpto(client, { from: wallet.address, terms: upto(sponsored), nonce: NONCE, ...window() });

    it('signs the payment alone when Permit2 may already spend enough', async () => {
      const made = await plan(chain({ allowance: 20_000n }));
      expect(made.permit).toBeUndefined();
      expect(made.payment).toMatchObject({
        from: wallet.address,
        max: 20_000n,
        spender: UPTO_PROXY_ADDRESS,
        to: SELLER,
        facilitator: SETTLER,
        nonce: BigInt(NONCE),
      });
    });

    it('adds a leave for Permit2 of exactly the maximum when the chain has none', async () => {
      const made = await plan(chain({ allowance: 19_999n, nonces: 4n }));
      expect(made.permit).toMatchObject({
        owner: wallet.address,
        spender: PERMIT2_ADDRESS,
        value: 20_000n,
        nonce: 4n,
        deadline: made.payment.deadline,
      });
    });

    it('signs nothing for a seller that will not carry that leave', async () => {
      await expect(plan(chain({ allowance: 0n }), false)).rejects.toThrow(/Permit2/);
    });

    it('survives being kept in a database row', async () => {
      const made = await plan(chain({ allowance: 0n, nonces: 9n }));
      expect(loadPlan(JSON.parse(JSON.stringify(storePlan(made))))).toEqual(made);
    });
  });

  it('signs what the receiving side accepts', async () => {
    const terms = upto();
    const made = await planUpto(chain({ allowance: 0n, nonces: 2n }), {
      from: wallet.address,
      terms,
      nonce: NONCE,
      ...window(),
    });
    // The wallet signs the JSON text Turnkey would be handed, nothing else.
    const texts = uptoPayloads(made);
    const sign = (text: string) => {
      const data = JSON.parse(text);
      delete data.types.EIP712Domain;
      return wallet.signTypedData(data);
    };
    const header = uptoHeader(terms, made, await sign(texts.payment), await sign(texts.permit!));
    const sent = JSON.parse(Buffer.from(header['payment-signature']!, 'base64').toString('utf8'));

    const received = parseUptoPayment(sent);
    expect(() =>
      checkUpto(received, { payTo: SELLER, facilitator: SETTLER, max: 20_000n }),
    ).not.toThrow();
    expect(
      await verifyTypedData({
        address: wallet.address,
        signature: received.signature,
        ...(uptoTypedData(received) as any),
      }),
    ).toBe(true);
    expect(received.permit).toMatchObject({ value: 20_000n, nonce: 2n, spender: PERMIT2_ADDRESS });
    expect(
      await verifyTypedData({
        address: wallet.address,
        signature: received.permit!.signature,
        ...(permitTypedData(received.permit!) as any),
      }),
    ).toBe(true);
    expect(sent.accepted).toEqual(terms.accepted);
  });

  it('refuses to pack a payment whose leave was planned and not signed', async () => {
    const made = await planUpto(chain({ allowance: 0n }), {
      from: wallet.address,
      terms: upto(),
      nonce: NONCE,
      ...window(),
    });
    expect(() => uptoHeader(upto(), made, '0x00')).toThrow(/not signed/);
  });

  it('reads a spent Permit2 nonce from its bit', async () => {
    const nonce = toHex((7n << 8n) | 5n, { size: 32 });
    const client = chain({ allowance: 0n, bitmap: 1n << 5n });
    expect(await uptoNonceUsed(client, wallet.address, nonce)).toBe(true);
    expect((client.readContract as jest.Mock).mock.calls[0][0].args).toEqual([wallet.address, 7n]);
    expect(
      await uptoNonceUsed(chain({ allowance: 0n, bitmap: 1n << 4n }), wallet.address, nonce),
    ).toBe(false);
  });

  describe('what the seller says it took', () => {
    const answer = (settled: unknown) => ({
      status: 200,
      headers: { 'payment-response': Buffer.from(JSON.stringify(settled)).toString('base64') },
      body: '',
      truncated: false,
    });

    it('is reported beside the maximum that was signed', () => {
      expect(settledAmount(answer({ success: true, amount: '700000' }), 2_000_000n)).toBe('0.7');
      expect(settledAmount(answer({ success: true, amount: '0' }), 2_000_000n)).toBe('0');
    });

    it('is not believed when it is more than was signed, or not a number', () => {
      expect(settledAmount(answer({ amount: '2000001' }), 2_000_000n)).toBeNull();
      expect(settledAmount(answer({ amount: 700000 }), 2_000_000n)).toBeNull();
      expect(settledAmount(answer({ amount: '-1' }), 2_000_000n)).toBeNull();
      expect(settledAmount(answer({}), 2_000_000n)).toBeNull();
    });
  });

  describe('the key of an agent in a person’s wallet', () => {
    const base = { turnkeyUserId: 'u', perPayment: '2', name: 'a' };
    const payee = '0x' + 'ab'.repeat(20);

    it('is one policy, unchanged, for an agent approved without it', () => {
      const policies = agentPolicies(base);
      expect(policies).toHaveLength(1);
      expect(policies[0]).toEqual(agentPolicy(base));
      expect(policies[0].condition).not.toContain('Permit');
      expect(agentPolicies({ ...base, upto: false })).toEqual(policies);
    });

    it('is one policy for each kind of signature, never an "or" between kinds', () => {
      const policies = agentPolicies({ ...base, upto: true, payees: [payee] });
      expect(policies).toHaveLength(3);
      const types = policies.map((p) => /primary_type == '(\w+)'/.exec(p.condition)![1]);
      expect(types).toEqual(['TransferWithAuthorization', 'PermitWitnessTransferFrom', 'Permit']);
      for (const [i, policy] of policies.entries()) {
        // Turnkey evaluates every clause: a policy that reads a field of
        // another kind of message errors on this one and allows nothing.
        expect(policy.condition.match(/primary_type ==/g)).toHaveLength(1);
        const reads = policy.condition.includes("typed_message['permitted']");
        expect(reads).toBe(i === 1);
        expect(policy.condition.includes("message['value']")).toBe(i !== 1);
        expect(
          policy.condition.startsWith("activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' && "),
        ).toBe(true);
        expect(policy.effect).toBe('EFFECT_ALLOW');
        expect(policy.consensus).toBe(policies[0].consensus);
      }
      expect(new Set(policies.map((p) => p.policyName)).size).toBe(3);
    });

    it('may sign a maximum under the same cap, through x402’s proxy only', () => {
      const [exact, permit2] = agentPolicies({ ...base, upto: true });
      expect(permit2.condition).toContain(
        "eth.eip_712.typed_message['permitted']['amount'] <= 2000000",
      );
      expect(permit2.condition).toContain(
        `eth.eip_712.typed_message['spender'] == '${UPTO_PROXY_ADDRESS.toLowerCase()}'`,
      );
      expect(permit2.condition).toContain(
        `eth.eip_712.domain.verifying_contract == '${PERMIT2_ADDRESS.toLowerCase()}'`,
      );
      // An exact payment is still allowed, and still capped.
      expect(exact.condition).toContain("eth.eip_712.message['value'] <= 2000000");
    });

    it('may give Permit2, and nobody else, leave for at most the cap', () => {
      const permit = agentPolicies({ ...base, upto: true })[2].condition;
      expect(permit).toContain(
        `eth.eip_712.typed_message['spender'] == '${PERMIT2_ADDRESS.toLowerCase()}'`,
      );
      expect(permit).toContain("eth.eip_712.typed_message['value'] <= 2000000");
    });

    it('keeps a maximum to the listed payees too', () => {
      const [exact, permit2] = agentPolicies({ ...base, upto: true, payees: [payee] });
      expect(exact.condition).toContain(`eth.eip_712.message['to'] == '${payee}'`);
      expect(permit2.condition).toContain(
        `eth.eip_712.typed_message['witness']['to'] == '${payee}'`,
      );
    });
  });
});
