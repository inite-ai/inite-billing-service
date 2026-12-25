/**
 * The ledger rows that say period credits expired, each naming the grant they
 * were part of in `metadata.expiredGrantId`:
 *
 * - `reset`: what was left in the period's bucket when the period turned
 *   over. It is also the mark of the turnover itself, which is why one of
 *   zero credits is written when nothing was left but a hold was open (see
 *   `CreditGrants.resetForPeriod`). An open hold reads "a `reset` newer than
 *   me" as "my period has ended".
 * - `expired`: period credits a hold was keeping when its period turned over,
 *   written when the hold ends without having used them. Not a `reset`,
 *   because it is not a turnover: written as one it would end the period of
 *   every other hold open on the balance.
 */
export const TURNOVER_ROW = 'reset';
export const HOLD_EXPIRY_ROW = 'expired';
export const EXPIRY_ROWS = [TURNOVER_ROW, HOLD_EXPIRY_ROW];
