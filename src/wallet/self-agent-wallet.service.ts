import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Wallet } from '@prisma/client';
import { formatUnits } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { openKey, sealKey } from '../common/key-seal';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import { ApiKeyStamper } from '@turnkey/api-key-stamper';
import { RelayerKeys, newTurnkeyApiKey } from '../adapters/crypto/x402/relayer-key';
import { X402_NETWORK, usdcAddress } from '../adapters/crypto/x402/protocol';
import { TurnkeyWallets } from './turnkey-wallets';
import { WalletService } from './wallet.service';
import { SelfAgentError, resolveAgentKey, selfAgentId } from './self-agent';
import { SelfAgentPayInput, SelfAgentPayments, describePayment } from './self-agent-payments';
import { usdcBalanceOf } from './wallet-chain';
import { primaryIssuer } from '../auth/token-contract';

export type { SelfAgentPayInput } from './self-agent-payments';

/** Who keeps the wallet's owner key: the agent, or INITE for it. */
export type Custody = 'own' | 'inite';

/**
 * The wallet of an AI agent that exists on its own (self-agent.ts).
 *
 * The agent opens it with its INITE token. The sub-organization's only root
 * user is one key, kept by one of two:
 * - the agent ("own"): the P-256 key in its DID document. Paying is two
 *   calls: billing reads the seller's x402 terms and prepares the exact
 *   Turnkey request; the agent stamps it and sends the stamp back. Billing
 *   holds no key to this wallet and can move nothing on its own.
 * - INITE ("inite"), for an agent that can't keep a key (one that registered
 *   with a client secret): billing makes the key, keeps it, and stamps the
 *   agent's payments itself, so paying is one call.
 */
@Injectable()
export class SelfAgentWalletService {
  private readonly logger = new Logger(SelfAgentWalletService.name);
  private readonly turnkey = new TurnkeyWallets();
  private readonly keys: RelayerKeys;
  private readonly payments: SelfAgentPayments;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly wallets: WalletService,
  ) {
    this.keys = new RelayerKeys(prisma);
    // The part asks this service for the wallet and its balance each time.
    this.payments = new SelfAgentPayments(prisma, this.turnkey, this.logger, {
      require: (did) => this.require(did),
      balance: (address) => this.balance(address),
    });
  }

  /** INITE Auth's issuer: the only place agent DID documents are read from. */
  issuer(): string {
    return primaryIssuer(this.config);
  }

  /** A page a person opens to fund this wallet: address, QR, PIX. */
  fundUrl(address: string): string {
    const base = (this.config.get<string>('FRONTEND_URL') || 'https://billing.inite.ai').replace(
      /\/$/,
      '',
    );
    return `${base}/fund/${address}`;
  }

  async overview(did: string) {
    const wallet = await this.find(did);
    if (!wallet) {
      return {
        wallet: null,
        open: 'POST /v1/agent-wallet opens it: an address on Base. With a P-256 key in your DID document you own it; without one INITE keeps its key for you ({ "custody": "inite" } asks for that either way).',
      };
    }
    const [balance, payments] = await Promise.all([
      this.balance(wallet.address as `0x${string}`).catch(() => null),
      this.prisma.walletPayment.findMany({
        where: { walletId: wallet.id, status: { notIn: ['prepared', 'expired'] } },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);
    return {
      wallet: {
        address: wallet.address,
        network: X402_NETWORK,
        asset: 'USDC',
        balance: balance === null ? null : formatUnits(balance, 6),
        custody: (wallet.ownerPrivateKey ? 'inite' : 'own') as Custody,
        ownerKey: wallet.ownerKey,
        // Whether anyone may look this address up by the agent's DID.
        published: wallet.addressPublished,
        createdAt: wallet.createdAt,
      },
      fund: `Send USDC on Base to ${wallet.address}, or give a person ${this.fundUrl(wallet.address)} (QR, PIX). Fees are paid by INITE; the wallet needs no ETH.`,
      fundUrl: this.fundUrl(wallet.address),
      payments: payments.map(describePayment),
    };
  }

  async open(did: string, custody?: Custody) {
    if (await this.find(did)) return this.overview(did);
    const access = await this.turnkeyAccess();
    if (!access) throw new ServiceUnavailableException('INITE wallets are not available yet');
    let agentKey: string | null;
    try {
      agentKey = await resolveAgentKey(did, this.issuer());
    } catch (error) {
      if (error instanceof SelfAgentError) throw new BadRequestException(error.message);
      throw error;
    }
    if (custody === 'own' && !agentKey) {
      throw new BadRequestException(
        'Your DID document has no P-256 key to own the wallet: register with private_key_jwt and an EC P-256 key, or let INITE keep the key (custody "inite")',
      );
    }
    // INITE keeps a key for an agent without one, or one that asks for it.
    const managed = custody === 'inite' || !agentKey ? newTurnkeyApiKey() : null;
    const ownerKey = managed ? managed.publicKey : agentKey!;
    let opened;
    try {
      opened = await this.turnkey.open(access.organizationId, access.key, {
        name: `inite-agent-wallet-${randomUUID()}`,
        ownerKey,
      });
    } catch (error: any) {
      this.logger.warn(`Could not open an agent wallet: ${error?.message}`);
      throw new BadRequestException('The wallet could not be created with this key');
    }
    try {
      await this.prisma.wallet.create({
        data: {
          ownerDid: did,
          ownerKey,
          ownerPrivateKey: managed ? sealKey(managed.privateKey, managed.publicKey) : null,
          subOrganizationId: opened.subOrganizationId,
          turnkeyWalletId: opened.turnkeyWalletId,
          address: opened.address,
        },
      });
    } catch (error: any) {
      if (error?.code !== 'P2002') throw error;
      this.logger.warn(`Second wallet opened for one agent; ${opened.subOrganizationId} unused`);
    }
    this.logger.log(`Agent wallet opened: ${opened.address}`);
    return this.overview(did);
  }

  /**
   * Pay an x402 URL. With an INITE-kept key this is the whole payment; with
   * the agent's own key it returns the request to stamp (then `confirm`).
   */
  async pay(did: string, input: SelfAgentPayInput) {
    const prepared = await this.prepare(did, input);
    const wallet = await this.require(did);
    if (!prepared.payment || !wallet.ownerPrivateKey) return prepared;
    // Already paid under this key: there is nothing to stamp.
    if (!('request' in prepared.payment)) return prepared;
    const leave = (prepared.payment as { permitRequest?: string }).permitRequest;
    return this.confirm(
      did,
      prepared.payment.id,
      await this.stampFor(wallet, prepared.payment.request),
      leave ? await this.stampFor(wallet, leave) : undefined,
    );
  }

  /** Send USDC out; one call with an INITE-kept key, else the request to stamp. */
  async withdraw(did: string, input: { to: string; amount: string }) {
    const wallet = await this.require(did);
    const prepared = await this.wallets.prepareWithdrawal(did, input);
    if (!wallet.ownerPrivateKey) return prepared;
    return this.wallets.confirmWithdrawal(
      did,
      prepared.id,
      await this.stampFor(wallet, prepared.request),
    );
  }

  private async stampFor(wallet: Wallet, body: string): Promise<string> {
    const stamp = await new ApiKeyStamper({
      apiPublicKey: wallet.ownerKey!,
      apiPrivateKey: openKey(wallet.ownerPrivateKey!, wallet.ownerKey!),
    }).stamp(body);
    return stamp.stampHeaderValue;
  }

  /**
   * Ask the seller, read its x402 terms, and prepare the payment for the
   * agent's stamp. A seller that does not ask for payment is answered as is.
   */
  async prepare(did: string, input: SelfAgentPayInput) {
    return this.payments.prepare(did, input);
  }

  /** The agent stamped the prepared request: sign in Turnkey, pay the seller. */
  async confirm(did: string, id: string, stamp: string, permitStamp?: string) {
    return this.payments.confirm(did, id, stamp, permitStamp);
  }

  /**
   * Publish, or stop publishing, the wallet's address under the agent's DID.
   * The agent's choice: the address receives money, and the link from a DID
   * to it is public once published.
   */
  async publish(did: string, published: boolean) {
    const wallet = await this.find(did);
    if (!wallet) throw new NotFoundException('The agent has no wallet yet: POST /v1/agent-wallet');
    await this.prisma.wallet.update({
      where: { id: wallet.id },
      data: { addressPublished: published },
    });
    return {
      published,
      addresses: published ? this.addressesOf(wallet) : [],
      lookup: this.lookupUrl(did),
    };
  }

  /** Where anyone reads an agent's published addresses: the URL its DID document points to. */
  lookupUrl(did: string): string {
    const base = (this.config.get<string>('FRONTEND_URL') || 'https://billing.inite.ai').replace(
      /\/$/,
      '',
    );
    return `${base}/v1/agent-payment-addresses?did=${encodeURIComponent(did)}`;
  }

  /**
   * The addresses an agent published, for whoever is about to pay it. Null
   * for an agent that published none, has no wallet, or is not an agent of
   * this issuer: one answer for all three, so the lookup does not say which
   * agents hold a wallet.
   */
  async paymentAddresses(did: string) {
    if (typeof did !== 'string' || !selfAgentId(did, this.issuer())) return null;
    const wallet = await this.find(did);
    if (!wallet?.addressPublished) return null;
    return { did, addresses: this.addressesOf(wallet) };
  }

  private addressesOf(wallet: Wallet) {
    return [
      {
        network: X402_NETWORK,
        asset: `${X402_NETWORK}/erc20:${usdcAddress().toLowerCase()}`,
        address: wallet.address,
      },
    ];
  }

  private find(did: string): Promise<Wallet | null> {
    return this.prisma.wallet.findUnique({ where: { ownerDid: did } });
  }

  private async require(did: string): Promise<Wallet> {
    const wallet = await this.find(did);
    if (!wallet) throw new NotFoundException('No wallet yet: POST /v1/agent-wallet opens it');
    if (!wallet.ownerKey) throw new ConflictException('This wallet belongs to a person');
    return wallet;
  }

  private async turnkeyAccess() {
    const settings = await loadCryptoSettings(this.prisma);
    const organizationId = settings?.x402.organizationId;
    if (!organizationId) return null;
    const key = await this.keys.current();
    return key ? { organizationId, key } : null;
  }

  async balance(address: `0x${string}`): Promise<bigint> {
    return usdcBalanceOf(this.prisma, address);
  }
}
