# One base for every stage, so the build and the runtime share its layers.
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS base

WORKDIR /app

# All dependencies, once: the build needs the dev ones (tailwind, typescript).
# The npm download cache is a BuildKit cache mount, so it is in no layer.
FROM base AS deps

COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM deps AS builder

# Build args
ARG NEXT_PUBLIC_API_URL=http://localhost:3000
ARG NEXT_PUBLIC_AUTH_SERVICE_URL=https://auth.inite.ai
ARG NEXT_PUBLIC_OAUTH_CLIENT_ID=inite-billing
# The commit being built. Next uses it as the deployment id, so a tab still
# running an older build reloads itself instead of rendering stale code.
ARG DEPLOYMENT_VERSION=
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_AUTH_SERVICE_URL=$NEXT_PUBLIC_AUTH_SERVICE_URL
ENV NEXT_PUBLIC_OAUTH_CLIENT_ID=$NEXT_PUBLIC_OAUTH_CLIENT_ID
ENV DEPLOYMENT_VERSION=$DEPLOYMENT_VERSION

# Copy source
COPY . .

# Build. next.config.mjs sets `output: 'standalone'`, so .next/standalone holds
# server.js and exactly the node_modules files the server loads.
RUN npm run build

# Production image: the traced server, the static assets, public/ and the MDX
# content. No node_modules install, no devDependencies, no build cache.
FROM base

# The standalone server carries the config of its build, deployment id
# included; the variable stays for anything that reads it at run time.
ARG DEPLOYMENT_VERSION=
ENV DEPLOYMENT_VERSION=$DEPLOYMENT_VERSION

# Create non-root user. /app is its own, as before.
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nextjs -u 1001 && \
    chown nextjs:nodejs /app

# --chown on the copy: a separate `chown -R` layer would store every file twice.
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
# Blog and legal MDX is read from disk at runtime (next-mdx-remote), so it must ship.
COPY --from=builder --chown=nextjs:nodejs /app/content ./content

USER nextjs

EXPOSE 3001

ENV NODE_ENV=production
ENV PORT=3001
# server.js binds to $HOSTNAME, which Docker sets to the container's own name,
# so it has to be said. `next start` listened on every interface, IPv6 and
# IPv4: `::` where the kernel has IPv6, 0.0.0.0 where it has none. Not 0.0.0.0
# everywhere: the health checks ask for http://localhost, which busybox wget
# resolves to ::1 first, and an IPv4-only listener refuses it.
CMD ["sh", "-c", "if grep -q . /proc/net/if_inet6 2>/dev/null; then HOSTNAME=::; else HOSTNAME=0.0.0.0; fi; export HOSTNAME; exec node server.js"]
