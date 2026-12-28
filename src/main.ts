import { NestFactory } from '@nestjs/core';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
import * as cookieParser from 'cookie-parser';
import { AppModule } from './app.module';
import { ProblemValidationPipe } from './common/problem/validation';
import { clientIpMiddleware } from './common/client-ip';
import { isInternalPeer, requestContextMiddleware } from './common/request-context';
import { httpMetricsMiddleware } from './metrics/http-metrics.middleware';
import { RequestLogger } from './common/request-logger';
import { installGracefulShutdown } from './common/shutdown/graceful-shutdown';

async function bootstrap() {
  // rawBody: capture the exact request bytes on `req.rawBody`. Provider webhook
  // signatures (Stripe, ONE, Resend/svix) are computed over the raw body — a
  // re-serialized `JSON.stringify(req.body)` does not match, so without this the
  // signatures fail (Stripe webhooks 403). Body is still parsed as usual.
  //
  // forceCloseConnections: when the application closes, connections still
  // open (a keep-alive socket, an MCP stream, a request that never finished
  // arriving) are closed with it. Otherwise the HTTP server waits for each
  // of them and a stop does not end.
  const app = await NestFactory.create(AppModule, { rawBody: true, forceCloseConnections: true });
  // Log lines carry the id of the request in flight.
  app.useLogger(new RequestLogger());

  // X-Forwarded-Proto and X-Forwarded-Host are read only on a connection from
  // the reverse proxy or the internal network (req.protocol, x402's resource).
  app
    .getHttpAdapter()
    .getInstance()
    .set('trust proxy', (address: string) => isInternalPeer(address));
  // The client address, before anything reads req.ip: the throttler, the risk
  // velocity checks, the security events (common/client-ip.ts).
  app.use(clientIpMiddleware());
  // Next: every response carries X-Request-Id, and the logger, the error
  // filter and the security events of a request share it (request-context.ts).
  app.use(requestContextMiddleware);
  // Every request is timed under its route's pattern (src/metrics).
  app.use(httpMetricsMiddleware);
  // Security headers & cookie parsing
  app.use(helmet());
  app.use(cookieParser());

  // Global validation pipe. ValidationPipe itself, throwing an exception that
  // also names the fields that failed (src/common/problem/validation.ts).
  app.useGlobalPipes(
    new ProblemValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // CORS
  app.enableCors({
    origin: process.env.CORS_ORIGINS?.split(',') || ['http://localhost:3001'],
    credentials: true,
  });

  // Swagger/OpenAPI (disabled in production)
  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('INITE Billing Service')
      .setDescription('Payment-rail agnostic billing and subscriptions API')
      .setVersion('1.0')
      .addBearerAuth()
      .addApiKey({ type: 'apiKey', in: 'header', name: 'x-api-key' }, 'service-key')
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api', app, document);
  }

  // Payment adapters self-register via the ConnectorRegistry (auto-discovered
  // by @RegisterConnector) — the orchestrator pulls them in on module init, so
  // there is no hand-maintained registration list here anymore.

  const port = process.env.PORT || 3000;
  await app.listen(port);

  // SIGTERM (a deploy, `docker stop`) and SIGINT: jobs and scheduled runs in
  // flight finish, then the application closes and its shutdown hooks run.
  installGracefulShutdown(app);

  console.log(`🚀 INITE Billing Service running on http://localhost:${port}`);
  console.log(`📚 Swagger docs available at http://localhost:${port}/api`);
}

bootstrap();
