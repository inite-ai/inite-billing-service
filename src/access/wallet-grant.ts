/**
 * The scope and the grant type of an agent wallet's token, as Auth issues
 * them. They live in the access layer because the principal is built from
 * them; the wallet module imports them from here, not the other way round.
 */
export const WALLET_SCOPE = 'wallet:pay';
export const WALLET_GRANT_TYPE = 'inite_wallet';
