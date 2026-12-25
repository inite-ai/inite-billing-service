import { Global, Module } from '@nestjs/common';
import { RedisService } from './redis.service';

/**
 * The application's one Redis client (`RedisService`), provided here and
 * nowhere else; a module injects it without importing anything, because this
 * module is global.
 *
 * Imported by the root module right after `DatabaseModule`. Nest runs the
 * shutdown hooks of global modules last and in reverse order of registration,
 * so the client is closed after the HTTP server and the queue workers, and
 * just before the database client.
 */
@Global()
@Module({
  providers: [RedisService],
  exports: [RedisService],
})
export class RedisModule {}
