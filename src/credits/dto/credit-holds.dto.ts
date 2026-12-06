import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateBy,
} from 'class-validator';
import { IsUserId } from '../../common/validators/is-user-id';
import { HOLD_TTL_MAX_SECONDS } from '../credit-holds.service';

/** At most this much JSON in a hold's metadata: it is copied onto the ledger row. */
const METADATA_MAX_BYTES = 2048;

const SmallObject = () =>
  ValidateBy({
    name: 'smallObject',
    validator: {
      validate: (value: unknown) =>
        value === undefined ||
        (typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value) &&
          JSON.stringify(value).length <= METADATA_MAX_BYTES),
      defaultMessage: () => `metadata is an object of at most ${METADATA_MAX_BYTES} bytes of JSON`,
    },
  });

export class CreateCreditHoldDto {
  @ApiProperty({ description: 'Whose credits: a person (UUID/DID) or an organisation, org:<uuid>' })
  @IsUserId()
  userId!: string;

  @ApiPropertyOptional({ description: 'A metered feature; with units. Or amount.' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  featureCode?: string;

  @ApiPropertyOptional({ description: 'Units to reserve (the most the call may use)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000_000)
  units?: number;

  @ApiPropertyOptional({ description: 'Credits to reserve, instead of featureCode + units' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  amount?: number;

  @ApiPropertyOptional({ description: "A key of the feature's tierRates" })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  modelTier?: string;

  @ApiProperty({ description: 'One hold per key, per service and customer: a retry returns it' })
  @IsString()
  @Matches(/^[A-Za-z0-9._:-]{1,200}$/, {
    message: 'idempotencyKey is 1 to 200 letters, digits, dots, colons, hyphens or underscores',
  })
  idempotencyKey!: string;

  @ApiPropertyOptional({ description: `Default 300, at most ${HOLD_TTL_MAX_SECONDS}` })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(HOLD_TTL_MAX_SECONDS)
  ttlSeconds?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  description?: string;

  @ApiPropertyOptional({
    description:
      'Kept on the ledger row, e.g. { actorUserId, courseId }; actorUserId feeds usage by actor',
  })
  @IsOptional()
  @IsObject()
  @SmallObject()
  metadata?: Record<string, unknown>;
}

export class SettleCreditHoldDto {
  @ApiPropertyOptional({ description: 'Units actually used; priced as the hold was' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  units?: number;

  @ApiPropertyOptional({ description: 'Credits actually used, instead of units' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  amount?: number;

  @ApiPropertyOptional({ description: 'The tier actually used, when it differs from the hold' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  modelTier?: string;
}

export class CreditOwnerQuery {
  @IsUserId()
  userId!: string;
}

export class CreditUsageQuery extends CreditOwnerQuery {
  @IsOptional() @IsISO8601({ strict: true }) from?: string;
  @IsOptional() @IsISO8601({ strict: true }) to?: string;
  @IsOptional() @IsIn(['feature', 'actor']) groupBy?: 'feature' | 'actor';
  @IsOptional() @IsString() @MaxLength(100) featureCode?: string;
}
