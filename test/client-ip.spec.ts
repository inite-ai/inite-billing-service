import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import * as request from 'supertest';
import {
  clientIp,
  clientIpMiddleware,
  createClientIpResolver,
  normalizeIp,
} from '../src/common/client-ip';
import { requestContext, requestContextMiddleware } from '../src/common/request-context';

/**
 * The client address is the one the trusted hops report: the reverse proxy on
 * the private network, and a Cloudflare edge for `CF-Connecting-IP`. It is
 * never the proxy's own address and never a header the caller wrote.
 *
 * Addresses are documentation ranges (RFC 5737, RFC 3849) except the hops,
 * which have to be in a private range and in a Cloudflare range to count.
 */
const PROXY = '172.18.0.5';
const CF_EDGE = '162.158.10.20';
const CF_EDGE_V6 = '2606:4700::1234';
const CLIENT = '203.0.113.7';
const OTHER = '198.51.100.9';
const CLIENT_V6 = '2001:db8:1:2:3:4:5:6';

describe('client address resolution', () => {
  const resolve = createClientIpResolver();

  describe('a forwarded chain from a trusted hop', () => {
    it('behind the proxy alone, the address the proxy saw is the client', () => {
      expect(
        resolve({ socketAddress: PROXY, forwardedFor: CLIENT, cfConnectingIp: undefined }),
      ).toBe(CLIENT);
    });

    it('behind the edge and the proxy, CF-Connecting-IP is the client, not the edge', () => {
      const ip = resolve({
        socketAddress: `::ffff:${PROXY}`,
        forwardedFor: `${CLIENT}, ${CF_EDGE}`,
        cfConnectingIp: CLIENT,
      });
      expect(ip).toBe(CLIENT);
      expect(ip).not.toBe(CF_EDGE);
    });

    it('walks through several private hops', () => {
      expect(
        resolve({
          socketAddress: PROXY,
          forwardedFor: `${CLIENT}, 10.0.0.4, 192.168.1.2`,
          cfConnectingIp: undefined,
        }),
      ).toBe(CLIENT);
    });

    it('reads a header that arrived as several lines', () => {
      expect(
        resolve({ socketAddress: PROXY, forwardedFor: [OTHER, CLIENT], cfConnectingIp: undefined }),
      ).toBe(CLIENT);
    });

    it('two clients behind the same proxy are two addresses', () => {
      const a = resolve({ socketAddress: PROXY, forwardedFor: CLIENT, cfConnectingIp: undefined });
      const b = resolve({ socketAddress: PROXY, forwardedFor: OTHER, cfConnectingIp: undefined });
      expect(a).not.toBe(b);
      expect(a).not.toBe(PROXY);
    });
  });

  describe('a header from a peer that is not trusted', () => {
    it('a public peer is the client, whatever its headers say', () => {
      expect(
        resolve({
          socketAddress: CLIENT,
          forwardedFor: `${OTHER}, 10.0.0.1`,
          cfConnectingIp: OTHER,
        }),
      ).toBe(CLIENT);
    });

    it('entries written to the left of the last trusted hop are never the answer', () => {
      expect(
        resolve({
          socketAddress: PROXY,
          forwardedFor: `${OTHER}, ${CLIENT}`,
          cfConnectingIp: undefined,
        }),
      ).toBe(CLIENT);
    });

    it('CF-Connecting-IP counts only when the hop before the proxy is an edge', () => {
      expect(
        resolve({
          socketAddress: PROXY,
          forwardedFor: `${CF_EDGE}, ${CLIENT}`,
          cfConnectingIp: OTHER,
        }),
      ).toBe(CLIENT);
      expect(resolve({ socketAddress: PROXY, forwardedFor: CLIENT, cfConnectingIp: OTHER })).toBe(
        CLIENT,
      );
    });

    it('a private address written in front of a public hop is not reached', () => {
      expect(
        resolve({
          socketAddress: PROXY,
          forwardedFor: `10.0.0.9, ${CLIENT}`,
          cfConnectingIp: undefined,
        }),
      ).toBe(CLIENT);
    });
  });

  describe('missing headers', () => {
    it('no forwarded header: the peer itself', () => {
      expect(
        resolve({ socketAddress: PROXY, forwardedFor: undefined, cfConnectingIp: undefined }),
      ).toBe(PROXY);
      expect(
        resolve({ socketAddress: '127.0.0.1', forwardedFor: undefined, cfConnectingIp: undefined }),
      ).toBe('127.0.0.1');
      expect(resolve({ socketAddress: CLIENT, forwardedFor: '', cfConnectingIp: undefined })).toBe(
        CLIENT,
      );
    });

    it('an edge that sent no CF-Connecting-IP: the next hop, or the edge', () => {
      expect(
        resolve({
          socketAddress: PROXY,
          forwardedFor: `${CLIENT}, ${CF_EDGE}`,
          cfConnectingIp: undefined,
        }),
      ).toBe(CLIENT);
      expect(
        resolve({ socketAddress: PROXY, forwardedFor: CF_EDGE, cfConnectingIp: undefined }),
      ).toBe(CF_EDGE);
    });

    it('no socket address: unknown, never a header', () => {
      expect(
        resolve({ socketAddress: undefined, forwardedFor: CLIENT, cfConnectingIp: CLIENT }),
      ).toBe('unknown');
    });

    it('something that is not an address stops the walk at the last known hop', () => {
      expect(
        resolve({
          socketAddress: PROXY,
          forwardedFor: 'not-an-address',
          cfConnectingIp: undefined,
        }),
      ).toBe(PROXY);
      expect(
        resolve({ socketAddress: PROXY, forwardedFor: CF_EDGE, cfConnectingIp: 'not-an-address' }),
      ).toBe(CF_EDGE);
    });
  });

  describe('IPv6', () => {
    it('an IPv6 client behind the proxy', () => {
      expect(
        resolve({ socketAddress: 'fd00::5', forwardedFor: CLIENT_V6, cfConnectingIp: undefined }),
      ).toBe(CLIENT_V6);
    });

    it('an IPv6 client behind an IPv6 edge', () => {
      expect(
        resolve({
          socketAddress: PROXY,
          forwardedFor: `${CLIENT_V6}, ${CF_EDGE_V6}`,
          cfConnectingIp: CLIENT_V6,
        }),
      ).toBe(CLIENT_V6);
    });

    it('a public IPv6 peer is the client, whatever its headers say', () => {
      expect(
        resolve({
          socketAddress: CLIENT_V6,
          forwardedFor: '2001:db8::bad',
          cfConnectingIp: '2001:db8::bad',
        }),
      ).toBe(CLIENT_V6);
    });

    it('loopback and link-local IPv6 peers are trusted hops', () => {
      expect(
        resolve({ socketAddress: '::1', forwardedFor: CLIENT_V6, cfConnectingIp: undefined }),
      ).toBe(CLIENT_V6);
      expect(
        resolve({ socketAddress: 'fe80::1', forwardedFor: CLIENT, cfConnectingIp: undefined }),
      ).toBe(CLIENT);
    });

    it('normalizeIp unwraps the IPv4-mapped and bracketed forms', () => {
      expect(normalizeIp('::ffff:10.0.0.1')).toBe('10.0.0.1');
      expect(normalizeIp('[2001:db8::1]')).toBe('2001:db8::1');
      expect(normalizeIp(' 203.0.113.7 ')).toBe('203.0.113.7');
      expect(normalizeIp('nothing')).toBeNull();
      expect(normalizeIp(undefined)).toBeNull();
    });
  });

  it('a caller in code can add proxies and replace the edge list', () => {
    const custom = createClientIpResolver({
      trustedProxies: '198.18.0.0/15, junk',
      cloudflareIps: '192.0.2.0/24',
    });
    expect(
      custom({ socketAddress: '198.18.0.1', forwardedFor: '192.0.2.9', cfConnectingIp: CLIENT }),
    ).toBe(CLIENT);
    expect(custom({ socketAddress: PROXY, forwardedFor: CF_EDGE, cfConnectingIp: CLIENT })).toBe(
      CF_EDGE,
    );
  });

  describe('the middleware', () => {
    const run = (socketAddress: string | undefined, headers: Record<string, string>) => {
      const req = { socket: { remoteAddress: socketAddress }, headers } as unknown as Request;
      const next = jest.fn();
      clientIpMiddleware()(req, {} as Response, next);
      expect(next).toHaveBeenCalledTimes(1);
      return req;
    };

    it('makes req.ip the resolved address', () => {
      const req = run(PROXY, {
        'x-forwarded-for': `${CLIENT}, ${CF_EDGE}`,
        'cf-connecting-ip': CLIENT,
      });
      expect(req.ip).toBe(CLIENT);
      expect(clientIp(req)).toBe(CLIENT);
    });

    it('leaves a public peer its own address', () => {
      expect(run(CLIENT, { 'x-forwarded-for': OTHER, 'cf-connecting-ip': OTHER }).ip).toBe(CLIENT);
    });

    it('clientIp answers unknown for a request without an address', () => {
      expect(clientIp({})).toBe('unknown');
      expect(clientIp({ ip: '' })).toBe('unknown');
    });
  });
});

/**
 * The application's own order of middleware and its global throttler, over
 * HTTP. The test's connection comes from loopback, a trusted hop, so
 * `X-Forwarded-For` here stands for what the reverse proxy sends.
 */
describe('client address over HTTP', () => {
  @Controller()
  class ProbeController {
    @Get('whoami')
    whoami() {
      return { ip: requestContext.get()?.ip };
    }
  }

  @Module({
    imports: [ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 2 }] })],
    controllers: [ProbeController],
    providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  })
  class ProbeModule {}

  let app: INestApplication;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(clientIpMiddleware());
    app.use(requestContextMiddleware);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = (forwardedFor?: string) => {
    const call = request(app.getHttpServer()).get('/whoami');
    return forwardedFor ? call.set('X-Forwarded-For', forwardedFor) : call;
  };

  it('the request context, which the security events read, holds the resolved address', async () => {
    const proxied = await get(`${OTHER}, ${CLIENT}`).expect(200);
    expect(proxied.body.ip).toBe(CLIENT);

    const edge = await get(`${CLIENT_V6}, ${CF_EDGE}`)
      .set('CF-Connecting-IP', CLIENT_V6)
      .expect(200);
    expect(edge.body.ip).toBe(CLIENT_V6);

    const bare = await get().expect(200);
    expect(['127.0.0.1', '::1']).toContain(bare.body.ip);
  });

  it('the throttler counts the resolved address, whatever is written in front of it', async () => {
    await get(`192.0.2.1, ${CLIENT}`).expect(200);
    await get(`192.0.2.2, ${CLIENT}`).expect(200);
    await get(`192.0.2.3, ${CLIENT}`).expect(429);
  });

  it('the throttler keeps a separate count for each client behind the proxy', async () => {
    await get(CLIENT).expect(200);
    await get(CLIENT).expect(200);
    await get(CLIENT).expect(429);
    await get(OTHER).expect(200);
  });
});
