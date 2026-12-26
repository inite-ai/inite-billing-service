import { randomUUID } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { newTurnkeyApiKey } from '../adapters/crypto/x402/relayer-key';
import { agentPolicy } from './agent-limits';
import { TurnkeyWallets } from './turnkey-wallets';

/**
 * The treasury as Turnkey holds it: a sub-organization opened with a root
 * key that exists only inside this function, one signer added to it, and the
 * policy that lets that signer sign USDC transfers of at most `perTransfer`
 * on Base and nothing else. Returns what billing keeps: the address and the
 * signer's key.
 */
export async function provisionTreasury(
  turnkey: TurnkeyWallets,
  organizationId: string,
  billingKey: Parameters<TurnkeyWallets['open']>[1],
  perTransfer: string,
) {
  // A root key for setup only: it never leaves this function.
  const root = newTurnkeyApiKey();
  const signer = newTurnkeyApiKey();
  const opened = await turnkey.open(organizationId, billingKey, {
    name: `inite-treasury-${randomUUID()}`,
    ownerKey: root.publicKey,
  });
  const users = await turnkey.submitWithKey(
    '/public/v1/submit/create_users',
    JSON.stringify({
      type: 'ACTIVITY_TYPE_CREATE_USERS_V4',
      timestampMs: String(Date.now()),
      organizationId: opened.subOrganizationId,
      parameters: {
        users: [
          {
            userName: 'INITE billing treasury signer',
            apiKeys: [
              {
                apiKeyName: 'INITE billing',
                publicKey: signer.publicKey,
                curveType: 'API_KEY_CURVE_P256',
              },
            ],
            authenticators: [],
            oauthProviders: [],
            userTags: [],
          },
        ],
      },
    }),
    root,
  );
  const turnkeyUserId: string | undefined = (users.createUsersResult ?? users.createUsersResultV4)
    ?.userIds?.[0];
  if (!turnkeyUserId) throw new ServiceUnavailableException('Turnkey made no signer');
  const policy = agentPolicy({ turnkeyUserId, perPayment: perTransfer, name: 'treasury' });
  await turnkey.submitWithKey(
    '/public/v1/submit/create_policy',
    JSON.stringify({
      type: 'ACTIVITY_TYPE_CREATE_POLICY_V3',
      timestampMs: String(Date.now()),
      organizationId: opened.subOrganizationId,
      parameters: {
        ...policy,
        policyName: 'INITE treasury: USDC on Base only',
        notes: `Card top-ups of INITE wallets. At most ${perTransfer} USDC a transfer. The root key was discarded after setup.`,
      },
    }),
    root,
  );
  return { opened, turnkeyUserId, signer };
}
