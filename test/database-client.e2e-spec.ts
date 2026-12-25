/**
 * The booted application holds one database client, and closing the
 * application closes it. The static half of this is
 * test/single-database-client.spec.ts; this half asks the container and the
 * database server.
 */
import { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/common/services/prisma.service';
import { TestAppModule } from './test-app.module';

const APPLICATION_NAME = `billing-one-client-${process.pid}`;

describe('one database client (booted application)', () => {
  let app: INestApplication;
  let observer: PrismaClient;
  const original = process.env.DATABASE_URL!;

  const connections = async (): Promise<number> => {
    const rows = await observer.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = ${APPLICATION_NAME}`;
    return Number(rows[0].n);
  };

  beforeAll(async () => {
    observer = new PrismaClient({ datasources: { db: { url: original } } });
    // The application's connections carry a name the observer's do not.
    const named = new URL(original);
    named.searchParams.set('application_name', APPLICATION_NAME);
    process.env.DATABASE_URL = named.toString();
    const moduleRef = await Test.createTestingModule({ imports: [TestAppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    process.env.DATABASE_URL = original;
    await observer.$disconnect();
  });

  it('every module is given the same PrismaService', () => {
    const instances = new Set<unknown>();
    let providers = 0;
    for (const moduleRef of app.get(ModulesContainer).values()) {
      const wrapper = moduleRef.providers.get(PrismaService);
      if (!wrapper) continue;
      providers += 1;
      instances.add(wrapper.instance);
    }
    expect(providers).toBe(1);
    expect(instances.size).toBe(1);
  });

  it('holds one connection at rest and never more than its pool', async () => {
    expect(await connections()).toBe(1);

    const limit = Number(new URL(process.env.DATABASE_URL!).searchParams.get('connection_limit'));
    expect(limit).toBeGreaterThan(0);
    const prisma = app.get(PrismaService);
    const burst = Promise.all(
      Array.from({ length: limit * 4 }, () => prisma.$queryRaw`SELECT 1 AS ok FROM pg_sleep(0.3)`),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await connections()).toBe(limit);
    await burst;
  });

  it('closing the application closes the client', async () => {
    await app.close();
    expect(await connections()).toBe(0);
  });
});
