import { getAddress } from 'viem';
import { PayeeDidError, didWebUrl, isPayeeOf, paymentAddresses } from '../src/wallet/payee-did';
import { PaymentRefused, assertPayee } from '../src/wallet/agent-payments.service';
import * as payeeDid from '../src/wallet/payee-did';

/**
 * Paying an agent: the terms name an address, and the payer checks it against
 * what the agent's DID published. What must hold: an address the DID did not
 * publish is not paid; a DID that cannot be read is not taken as a yes; an
 * endpoint cannot vouch for a DID that is not its own; and a DID never turns
 * into a URL other than its own document's.
 */
describe('whose address is this: an agent’s payment addresses by its DID', () => {
  const DID = 'did:web:auth-api.inite.ai:agents:dcr_0123456789abcdef0123456789abcdef';
  const DOC = 'https://auth-api.inite.ai/agents/dcr_0123456789abcdef0123456789abcdef/did.json';
  const LIST = `https://billing.inite.ai/v1/agent-payment-addresses?did=${encodeURIComponent(DID)}`;
  const MINE = getAddress('0x5555555555555555555555555555555555555555');
  const OTHER = getAddress('0x6666666666666666666666666666666666666666');
  const BASE = 'eip155:8453';

  const web = (pages: Record<string, unknown>) => {
    const fetchJson = jest.fn(async (url: string) => {
      if (!(url in pages)) throw new PayeeDidError(`${url} answered 404`);
      return pages[url];
    });
    return fetchJson;
  };
  const document = (service: unknown[]) => ({ id: DID, service });
  const pointer = { id: `${DID}#payments`, type: 'PaymentAddresses', serviceEndpoint: LIST };
  const listed = { did: DID, addresses: [{ network: BASE, address: MINE }] };

  it('turns a did:web into the URL of its own document and nothing else', () => {
    expect(didWebUrl(DID)).toBe(DOC);
    expect(didWebUrl('did:web:example.com')).toBe('https://example.com/.well-known/did.json');
    expect(didWebUrl('did:web:example.com%3A8443:a')).toBe('https://example.com:8443/a/did.json');
    for (const bad of [
      'did:key:z6MkPerson',
      'did:web:',
      'did:web:example.com:..:secret',
      'did:web:example.com%2Fevil',
      'did:web:user%40example.com',
      'did:web:example.com:a%2F..%2Fb',
      'did:web:example.com:a?x=1',
      'https://example.com/did.json',
    ]) {
      expect(() => didWebUrl(bad)).toThrow(PayeeDidError);
    }
  });

  it('reads the addresses through the pointer in the DID document', async () => {
    const fetchJson = web({ [DOC]: document([pointer]), [LIST]: listed });
    expect(await paymentAddresses(DID, fetchJson)).toEqual([{ network: BASE, address: MINE }]);
    expect(await isPayeeOf(DID, MINE.toLowerCase(), BASE, fetchJson)).toBe(true);
    expect(await isPayeeOf(DID, OTHER, BASE, fetchJson)).toBe(false);
    // The same address on another network is another address.
    expect(await isPayeeOf(DID, MINE, 'eip155:1', fetchJson)).toBe(false);
  });

  it('reads addresses written in the document itself', async () => {
    const inline = {
      type: 'PaymentAddresses',
      serviceEndpoint: { addresses: [{ network: BASE, address: MINE }] },
    };
    expect(await isPayeeOf(DID, MINE, BASE, web({ [DOC]: document([inline]) }))).toBe(true);
  });

  it('says no for a DID that published nothing', async () => {
    const other = {
      type: 'OAuthClient',
      serviceEndpoint: { addresses: [{ network: BASE, address: MINE }] },
    };
    expect(await isPayeeOf(DID, MINE, BASE, web({ [DOC]: document([other]) }))).toBe(false);
    expect(await isPayeeOf(DID, MINE, BASE, web({ [DOC]: { id: DID } }))).toBe(false);
  });

  it('does not let a document or a list speak for another DID', async () => {
    await expect(
      isPayeeOf(
        DID,
        MINE,
        BASE,
        web({ [DOC]: { ...document([pointer]), id: 'did:web:evil.example' } }),
      ),
    ).rejects.toThrow(PayeeDidError);
    await expect(
      isPayeeOf(
        DID,
        MINE,
        BASE,
        web({ [DOC]: document([pointer]), [LIST]: { ...listed, did: 'did:web:evil.example' } }),
      ),
    ).rejects.toThrow(/another DID/);
  });

  it('does not take an unreadable DID as a yes', async () => {
    await expect(isPayeeOf(DID, MINE, BASE, web({}))).rejects.toThrow(PayeeDidError);
    await expect(isPayeeOf(DID, MINE, BASE, web({ [DOC]: document([pointer]) }))).rejects.toThrow(
      PayeeDidError,
    );
  });

  describe('a DID document that tries to keep billing busy', () => {
    const endpoint = (n: number) => `https://lists.example/${n}`;
    const many = (count: number) =>
      document(
        Array.from({ length: count }, (_, n) => ({
          id: `${DID}#p${n}`,
          type: 'PaymentAddresses',
          serviceEndpoint: endpoint(n),
        })),
      );

    it('has only its first few address lists fetched', async () => {
      const pages: Record<string, unknown> = { [DOC]: many(20) };
      for (let n = 0; n < 20; n++) pages[endpoint(n)] = listed;
      const fetchJson = web(pages);
      await paymentAddresses(DID, fetchJson);
      // The document and two lists, whatever the document names.
      expect(fetchJson).toHaveBeenCalledTimes(1 + payeeDid.MAX_ENDPOINTS);
    });

    it('is given up on when it does not answer in time', async () => {
      jest.useFakeTimers();
      try {
        const never = jest.fn(() => new Promise(() => undefined));
        const check = paymentAddresses(DID, never as any);
        const refused = expect(check).rejects.toThrow(/too long/);
        await jest.advanceTimersByTimeAsync(payeeDid.CHECK_DEADLINE_MS + 1);
        await refused;
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('at the moment of paying', () => {
    const refuse = (reason: string, message: string): never => {
      throw new PaymentRefused(reason, message);
    };
    afterEach(() => jest.restoreAllMocks());

    it('pays without a check when the payer named no DID', async () => {
      const spy = jest.spyOn(payeeDid, 'isPayeeOf');
      await expect(assertPayee(undefined, MINE, refuse)).resolves.toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    });

    it('refuses an address the DID did not publish, and a DID it could not read', async () => {
      jest.spyOn(payeeDid, 'isPayeeOf').mockResolvedValueOnce(false);
      await expect(assertPayee(DID, OTHER, refuse)).rejects.toMatchObject({
        reason: 'payee_address_mismatch',
      });
      jest.spyOn(payeeDid, 'isPayeeOf').mockRejectedValueOnce(new PayeeDidError('answered 404'));
      await expect(assertPayee(DID, MINE, refuse)).rejects.toMatchObject({
        reason: 'payee_unverified',
      });
      jest.spyOn(payeeDid, 'isPayeeOf').mockResolvedValueOnce(true);
      await expect(assertPayee(DID, MINE, refuse)).resolves.toBeUndefined();
    });
  });
});
