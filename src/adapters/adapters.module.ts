import { Module } from '@nestjs/common';
import { OneAdapter } from './one/one.adapter';
import { CryptoAdapter } from './crypto/crypto.adapter';
import { LavaAdapter } from './lava/lava.adapter';
import { StripeAdapter } from './stripe/stripe.adapter';
import { AppleIAPAdapter } from './apple-iap/apple-iap.adapter';
import { GooglePlayAdapter } from './google-play/google-play.adapter';
import { HodleAdapter } from './hodle/hodle.adapter';

@Module({
  providers: [
    OneAdapter,
    CryptoAdapter,
    LavaAdapter,
    StripeAdapter,
    AppleIAPAdapter,
    GooglePlayAdapter,
    HodleAdapter,
  ],
  exports: [
    OneAdapter,
    CryptoAdapter,
    LavaAdapter,
    StripeAdapter,
    AppleIAPAdapter,
    GooglePlayAdapter,
    HodleAdapter,
  ],
})
export class AdaptersModule {}
