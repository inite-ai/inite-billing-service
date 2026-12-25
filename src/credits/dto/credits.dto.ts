import { IsUserId } from '../../common/validators/is-user-id';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * The longest key a caller may send. The ledger column is VarChar(255) and
 * the key is stored behind `consume:svc:<service uuid>:` (49 characters at
 * most), so 200 leaves room. The same alphabet and length as a hold's key.
 */
export const CONSUME_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

/**
 * Body for POST /v1/credits/consume — the debit path every product module
 * calls. Credits are integers, so a fractional or absurd `amount`/`units` is
 * rejected rather than silently mangled by the ledger.
 *
 * `userId` and `serviceId` are still overridden from the authenticated caller
 * in the controller (a service key may only act in its own scope); validating
 * them here only rejects malformed input earlier.
 */
export class ConsumeCreditsDto {
  @IsOptional()
  @IsUserId()
  userId?: string;

  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  amount?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  featureCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  units?: number;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  modelTier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, any>;

  /**
   * Charge once for this key. Optional: a call without it is charged every
   * time it arrives, as it always was.
   */
  @ApiPropertyOptional({
    description:
      'Charge once per key, per caller and customer. The same key with the same charge again ' +
      'moves nothing and answers `replayed: true`; with another amount, feature, units or tier ' +
      'it is refused 409 `idempotency_key_reused`. A call refused for want of credits or by a ' +
      'quota keeps no key. 1 to 200 letters, digits, dots, colons, hyphens or underscores.',
    maxLength: 200,
    pattern: CONSUME_KEY_PATTERN.source,
  })
  @IsOptional()
  @IsString()
  @Matches(CONSUME_KEY_PATTERN, {
    message: 'idempotencyKey is 1 to 200 letters, digits, dots, colons, hyphens or underscores',
  })
  idempotencyKey?: string;
}

/**
 * Body for POST /v1/credits/adjust (service accounts only). Signed: negative
 * burns, positive mints — bounded on both sides so an extra digit is a 400
 * rather than a ledger entry.
 */
export class AdjustCreditsDto {
  @IsOptional()
  @IsUserId()
  userId?: string;

  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @Type(() => Number)
  @IsInt()
  @Min(-1_000_000)
  @Max(1_000_000)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}
