import { Global, Module } from '@nestjs/common';
import { PrismaService } from '../services/prisma.service';

/**
 * The application's one database client.
 *
 * `PrismaService` is a `PrismaClient`, and a client is a connection pool. It
 * used to be listed in the `providers` of every module that needed it, and
 * Nest builds a provider once per module that lists it: 33 clients, each with
 * a pool of its own. It is provided here and nowhere else
 * (test/single-database-client.spec.ts fails otherwise); a module injects it
 * without importing anything, because this module is global.
 *
 * Imported first by the root module. Nest runs the shutdown hooks of global
 * modules last and in reverse order of registration, so the client is closed
 * after the HTTP server and the queue workers that still use it.
 */
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class DatabaseModule {}
