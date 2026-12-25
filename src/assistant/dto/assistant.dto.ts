import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** Body for POST /v1/assistant/generate-features. */
export class GenerateFeaturesDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  type!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  creditsPerPeriod?: number;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  locale?: string;
}

/**
 * The longest chat message, in characters. One number for the DTO and the
 * service: the DTO used to allow 32 000 while the service refused anything
 * over 5000, after the stream had begun.
 */
export const ASSISTANT_MESSAGE_MAX_LENGTH = 5000;

/**
 * Body for POST /v1/assistant/chat. The message is bounded before it becomes
 * model input — an unbounded body is billable tokens.
 */
export class ChatDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(ASSISTANT_MESSAGE_MAX_LENGTH)
  message!: string;

  @IsOptional()
  @IsUUID()
  conversationId?: string;
}
