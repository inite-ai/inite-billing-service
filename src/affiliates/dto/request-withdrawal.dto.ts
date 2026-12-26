import { Transform } from 'class-transformer';
import { IsOptional, IsString, Length, Matches } from 'class-validator';
import { parseDecimalAmount } from '../../common/money';

/**
 * Body for POST /v1/affiliates/me/withdraw. Omitting `amount` (or sending
 * null) withdraws the whole available balance.
 *
 * When given, `amount` is money: a positive decimal of at most four fraction
 * digits, the precision the ledger stores. It may be sent as a JSON string
 * ("12.3456") or, as callers send it today, a JSON number (12.3456). Either
 * way it reaches the service as decimal text and is never used as a binary
 * float; how a JSON number is read exactly is in `parseDecimalAmount`.
 * Anything else stays as it was sent and fails the checks below.
 */
export class RequestWithdrawalDto {
  @IsOptional()
  @Transform(({ value }) =>
    value === null || value === undefined ? value : (parseDecimalAmount(value) ?? value),
  )
  @Matches(/^\d{1,15}(\.\d{1,4})?$/, {
    message: 'amount must be a decimal number with at most 4 decimal places',
  })
  @Matches(/[1-9]/, { message: 'amount must be greater than zero' })
  amount?: string;

  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency?: string;
}
