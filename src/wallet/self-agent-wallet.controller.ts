import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { RequestUser, User } from '../auth/decorators/user.decorator';
import { SelfAgentGuard } from './self-agent.guard';
import { SelfAgentWalletService } from './self-agent-wallet.service';
import { WalletService } from './wallet.service';
import { Access, Public, Token } from '../common/access-policy';

class OpenDto {
  /** "own": the P-256 key in the agent's DID document owns it; "inite": INITE keeps the key. Default: own if there is one. */
  @IsOptional() @IsIn(['own', 'inite']) custody?: 'own' | 'inite';
}

class PayDto {
  @IsString() @MaxLength(2000) url!: string;
  /** The most the agent agrees to pay, in USDC. */
  @IsString() @MaxLength(24) maxAmount!: string;
  @IsOptional() @IsString() @MaxLength(10) method?: string;
  @IsOptional() @IsObject() headers?: Record<string, string>;
  @IsOptional() @IsString() @MaxLength(65_536) body?: string;
  /** The same key with the same request is not paid twice. */
  @IsString() @MaxLength(128) operationKey!: string;
  /** The DID of the agent being paid: nothing is paid to an address it did not publish. */
  @IsOptional() @IsString() @MaxLength(500) payeeDid?: string;
}

class PublishDto {
  @IsBoolean() published!: boolean;
}

class StampDto {
  /** The agent key's stamp of the prepared request (Turnkey's X-Stamp value). */
  @IsString() @MaxLength(4096) stamp!: string;
}

class PaymentStampDto extends StampDto {
  /**
   * The stamp of `permitRequest`, when the prepared payment has one: the
   * wallet's leave for Permit2, which an "upto" payment moves through.
   */
  @IsOptional() @IsString() @MaxLength(4096) permitStamp?: string;
}

class WithdrawDto {
  @IsString() @MaxLength(64) to!: string;
  @IsString() @MaxLength(24) amount!: string;
}

/**
 * The wallet of an AI agent with its own INITE identity: opened by the agent,
 * owned by the agent's key, funded by anyone who sends USDC to its address.
 */
@ApiTags('Agent wallet')
@ApiBearerAuth()
@UseGuards(SelfAgentGuard)
@Access(Token({ audience: 'agent-wallet', subject: ['agent'] }))
@Controller('v1/agent-wallet')
export class SelfAgentWalletController {
  constructor(
    private readonly agentWallets: SelfAgentWalletService,
    private readonly wallets: WalletService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'The agent’s wallet: address to fund, balance, payments' })
  overview(@User() user: RequestUser) {
    return this.agentWallets.overview(user.userId);
  }

  @Post()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Open the wallet, owned by the agent’s key or by one INITE keeps for it',
  })
  open(@User() user: RequestUser, @Body() body: OpenDto) {
    return this.agentWallets.open(user.userId, body?.custody);
  }

  @Put('published')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary:
      'Publish, or stop publishing, the wallet’s address under the agent’s DID, so a payer can check whose it is',
  })
  publish(@User() user: RequestUser, @Body() body: PublishDto) {
    return this.agentWallets.publish(user.userId, body.published);
  }

  @Post('payments')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary:
      'Pay an x402 URL: at once with an INITE-kept key, else the request for the agent’s stamp',
  })
  pay(@User() user: RequestUser, @Body() body: PayDto) {
    return this.agentWallets.pay(user.userId, body);
  }

  @Post('payments/:id/confirm')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Pay with the stamped request: Turnkey signs, the seller is paid' })
  confirm(
    @User() user: RequestUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: PaymentStampDto,
  ) {
    return this.agentWallets.confirm(user.userId, id, body.stamp, body.permitStamp);
  }

  @Post('withdrawals')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary:
      'Send USDC out: at once with an INITE-kept key, else the request for the agent’s stamp',
  })
  prepareWithdrawal(@User() user: RequestUser, @Body() body: WithdrawDto) {
    return this.agentWallets.withdraw(user.userId, body);
  }

  @Post('withdrawals/:id/confirm')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Send a transfer the agent stamped' })
  confirmWithdrawal(
    @User() user: RequestUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: StampDto,
  ) {
    return this.wallets.confirmWithdrawal(user.userId, id, body.stamp);
  }
}

/**
 * Whose address is this? The addresses an agent chose to publish under its
 * DID, for whoever is about to pay it. Public and unauthenticated on purpose:
 * the payer is anyone. An agent's DID document at INITE Auth points here.
 */
@ApiTags('Agent wallet')
@Access(Public())
@Controller('v1/agent-payment-addresses')
export class AgentPaymentAddressesController {
  constructor(private readonly agentWallets: SelfAgentWalletService) {}

  @Get()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'The payment addresses an agent published, by its DID' })
  async addresses(@Query('did') did: string) {
    const found = await this.agentWallets.paymentAddresses(did);
    // One answer for "no such agent", "no wallet" and "not published".
    if (!found) throw new NotFoundException('This DID publishes no payment addresses here');
    return found;
  }
}
