import {
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsObject,
  IsUrl,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CHAIN_IDS } from '../../adapters/crypto/chains';

export enum CheckoutMode {
  PAYMENT = 'PAYMENT',
  SUBSCRIPTION = 'SUBSCRIPTION',
}

// NOTE: the canonical rail identity lives in src/common/connectors/rail.ts
// (RAILS). The old narrow `PaymentRail` enum here (ONE/LAVA/CRYPTO only) was
// never imported anywhere and disagreed with the real rails, so it was removed.

export class CreateCheckoutSessionDto {
  @ApiProperty({ description: 'Price code to purchase' })
  @IsString()
  priceCode: string;

  @ApiPropertyOptional({
    enum: CheckoutMode,
    description:
      'Left out, the price decides: a plan is a subscription, anything else is bought once. PAYMENT on a plan buys one period.',
  })
  @IsOptional()
  @IsEnum(CheckoutMode)
  mode?: CheckoutMode;

  @ApiPropertyOptional({ description: 'Success redirect URL' })
  @IsUrl()
  @IsOptional()
  successUrl?: string;

  @ApiPropertyOptional({ description: 'Error redirect URL' })
  @IsUrl()
  @IsOptional()
  errorUrl?: string;

  @ApiPropertyOptional({ description: 'Additional metadata' })
  @IsObject()
  @IsOptional()
  metadata?: Record<string, any>;

  @ApiPropertyOptional({ description: 'Referral code for affiliate tracking' })
  @IsString()
  @IsOptional()
  referralCode?: string;

  @ApiPropertyOptional({ description: 'User ID (required for service-to-service calls)' })
  @IsString()
  @IsOptional()
  userId?: string;

  @ApiPropertyOptional({
    description:
      "Buyer's language for the hosted checkout page (en, ru, pt, es; a tag like pt-BR is reduced to its language). Unsupported values are ignored.",
    example: 'pt',
  })
  @IsString()
  @IsOptional()
  @MaxLength(16)
  locale?: string;
}

export class CheckoutSessionResponseDto {
  @ApiProperty({ description: 'Session ID (order ID)' })
  sessionId: string;

  @ApiProperty({ description: 'Checkout URL to redirect user' })
  checkoutUrl: string;

  @ApiPropertyOptional({
    description:
      'Where an AI agent with a wallet pays the session itself over x402 (USDC on Base), when available',
  })
  x402Url?: string;
}

export class PaySessionDto {
  @ApiPropertyOptional({ description: 'Payment rail (provider code)' })
  @IsString()
  @IsOptional()
  rail?: string;

  @ApiPropertyOptional({ description: 'Promo code for discount' })
  @IsString()
  @IsOptional()
  promoCode?: string;

  // The list is the rail's own (CHAINS): a network the rail offers at
  // checkout must be one this request can name. It used to be four names
  // written out here, so the six EVM networks added to the rail since (BNB
  // Chain, Polygon, Arbitrum, Optimism, Base, Avalanche) were offered as ways
  // to pay and then refused when chosen.
  @ApiPropertyOptional({
    description: 'Crypto rail only: the network to pay on',
    enum: CHAIN_IDS,
  })
  @IsIn(CHAIN_IDS)
  @IsOptional()
  cryptoChain?: string;

  @ApiPropertyOptional({
    description: 'Crypto rail only: the token to pay with',
    enum: ['USDT', 'USDC'],
  })
  @IsIn(['USDT', 'USDC'])
  @IsOptional()
  cryptoToken?: string;

  @ApiPropertyOptional({
    description:
      'How to pay within the rail, for rails that offer a choice — e.g. CARD or SBP on lava.top',
  })
  @IsString()
  @MaxLength(40)
  @IsOptional()
  method?: string;
}

export class PaySessionResponseDto {
  @ApiProperty({ description: 'Checkout/redirect URL' })
  checkoutUrl: string;

  @ApiPropertyOptional({ description: 'Payment Intent ID (if payment created)' })
  paymentIntentId?: string;

  @ApiPropertyOptional({
    description:
      'Payment instructions for a rail with no page to redirect to — for crypto: the address, the exact amount, the deadline and progress.',
  })
  payment?: Record<string, any> | null;
}

/**
 * Body for POST /v1/checkout/validate-promo — the pre-checkout check the
 * frontend runs before showing a discount.
 */
export class ValidatePromoCodeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  promoCode!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  priceCode!: string;
}
