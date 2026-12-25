# One base for every stage, so the build and the runtime share its layers
# (openssl included: the Prisma engines link against it).
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS base

RUN apk add --no-cache openssl

WORKDIR /app

# Build stage
FROM base AS builder

COPY package*.json ./
COPY tsconfig*.json ./
COPY nest-cli.json ./
COPY prisma ./prisma

# The one install (postinstall runs `prisma generate`). The npm download cache
# is a BuildKit cache mount, so it is in no layer.
RUN --mount=type=cache,target=/root/.npm npm ci

COPY src ./src
RUN npm run build

# Fail the build here rather than at container start: a stray .ts outside src
# shifts tsc's rootDir and moves the entrypoint to dist/src/main.js, which
# otherwise only surfaces in production as a MODULE_NOT_FOUND crash loop.
RUN test -f dist/main.js || (echo "Build error: dist/main.js missing — check tsconfig include/rootDir" && ls -R dist | head -50 && exit 1)

# Turn the same tree into the production one instead of installing a second
# time in the runtime stage: devDependencies go, the generated Prisma client
# stays as generated (--ignore-scripts: no second `prisma generate`). The
# prisma CLI stays too — @prisma/client names it as a peer, and
# scripts/migrate.sh runs it at every container start. The TypeScript compiler
# is a peer of viem and of nothing that runs, so it goes. The last command
# fails the build if the CLI the container needs at start is not there.
RUN npm prune --omit=dev --ignore-scripts && \
    rm -rf node_modules/typescript && \
    node_modules/.bin/prisma --version

# Production stage
FROM base

# Create non-root user. /app is its own, as before.
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nestjs -u 1001 && \
    chown nestjs:nodejs /app

# --chown on each copy: a separate `chown -R /app` layer stores every file a
# second time, which nearly doubled this image.
COPY --chown=nestjs:nodejs package*.json ./
COPY --from=builder --chown=nestjs:nodejs /app/prisma ./prisma
COPY --from=builder --chown=nestjs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nestjs:nodejs /app/dist ./dist
COPY --chown=nestjs:nodejs scripts/migrate.sh ./scripts/migrate.sh

USER nestjs

EXPOSE 3000

# `exec`: the application is PID 1 whatever the shell, so the SIGTERM of
# `docker stop` reaches it (src/common/shutdown/graceful-shutdown.ts handles
# it). busybox's sh already replaced itself with the last command of `-c`;
# this no longer depends on that. test/graceful-stop/run.sh checks, on the
# built image, that PID 1 is node and that a stop exits 0 within seconds.
CMD ["sh", "-c", "sh scripts/migrate.sh && exec node dist/main"]
