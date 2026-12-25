#!/usr/bin/env bash
# Checks, on the built API image, that a stop is a shutdown and not a kill:
#
#   - PID 1 of the container is the application (node), not a shell;
#   - `docker stop` ends long before its grace period, with exit code 0
#     (137 would be the SIGKILL that follows a SIGTERM nobody handled), also
#     while a client holds a connection open;
#   - the application logged that it drained its work and closed.
#
#   test/graceful-stop/run.sh                 builds the image from this tree
#   IMAGE=inite-billing-service:ci test/graceful-stop/run.sh   uses that image
#
# Needs docker. Starts a Postgres (pgvector) and a Redis on a network of its
# own, publishes no port; everything is named bill-stop-<pid>-* and removed on
# exit (KEEP=1 leaves it).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
P="bill-stop-$$"
NET="$P-net"
PG="$P-pg"
REDIS="$P-redis"
API="$P-api"
GRACE=30
# An idle application is expected to be gone in a second or two.
MAX_STOP_SECONDS=${MAX_STOP_SECONDS:-15}
IMAGE=${IMAGE:-}

say() { printf '%s\n' "$*"; }
fail() {
  say "FAIL: $*"
  say "--- last log lines of the API container ---"
  docker logs --tail 60 "$API" 2>&1 || true
  exit 1
}
cleanup() {
  [ "${KEEP:-0}" = 1 ] && return
  docker rm -f "$API" "$PG" "$REDIS" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [ -z "$IMAGE" ]; then
  IMAGE="$P-image"
  say "→ building $IMAGE"
  docker build -q -t "$IMAGE" "$REPO" >/dev/null
  trap 'cleanup; [ "${KEEP:-0}" = 1 ] || docker rmi "$IMAGE" >/dev/null 2>&1 || true' EXIT
fi

docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" \
  -e POSTGRES_DB=billing -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  pgvector/pgvector:pg15 >/dev/null
docker run -d --name "$REDIS" --network "$NET" redis:7-alpine >/dev/null

for _ in $(seq 1 60); do
  docker exec "$PG" pg_isready -U postgres -q 2>/dev/null && break
  sleep 1
done
docker exec "$PG" pg_isready -U postgres -q || fail "postgres did not start"

# The image's own command: migrations, then the application.
docker run -d --name "$API" --network "$NET" \
  -e NODE_ENV=production -e PORT=3000 \
  -e "DATABASE_URL=postgresql://postgres:postgres@$PG:5432/billing?schema=billing" \
  -e "REDIS_URL=redis://$REDIS:6379" \
  -e JWT_SECRET=graceful-stop-test-secret-not-a-real-one \
  -e KEY_SEAL_SECRET=Z3JhY2VmdWwtc3RvcC10ZXN0LW5vdC1hLXJlYWwta2V5ISE= \
  -e JWT_ISSUER=https://auth.example.test \
  -e JWT_AUDIENCE=graceful-stop-test \
  -e AUTH_SERVICE_URL=https://auth.example.test \
  -e FRONTEND_URL=https://billing.example.test \
  "$IMAGE" >/dev/null

say "→ waiting for /health/ready"
ready=0
for _ in $(seq 1 120); do
  if [ "$(docker inspect -f '{{.State.Running}}' "$API")" != true ]; then
    fail "the container exited while starting"
  fi
  if docker exec "$API" wget --spider -q http://localhost:3000/health/ready 2>/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
[ "$ready" = 1 ] || fail "the application was not ready in 120 s"

pid1="$(docker exec "$API" sh -c "tr '\0' ' ' </proc/1/cmdline")"
say "→ PID 1: $pid1"
case "$pid1" in
  node\ *) ;;
  *) fail "PID 1 is not the application (it is: $pid1)" ;;
esac

# A client that holds a connection open with a request it never finishes: the
# HTTP server would wait for it (up to its header timeout) unless the close
# takes open connections with it.
docker exec -d "$API" node -e "
  const s = require('net').connect(3000, '127.0.0.1');
  s.write('GET /health HTTP/1.1\\r\\nHost: localhost\\r\\n');
  s.on('error', () => {}); setInterval(() => {}, 1000);"
sleep 1

say "→ docker stop -t $GRACE"
started=$(date +%s)
docker stop -t "$GRACE" "$API" >/dev/null
took=$(($(date +%s) - started))
code="$(docker inspect -f '{{.State.ExitCode}}' "$API")"
say "→ stopped in ${took}s with exit code $code"

[ "$code" = 0 ] || fail "exit code $code, expected 0 (137 is SIGKILL after an unanswered SIGTERM)"
[ "$took" -le "$MAX_STOP_SECONDS" ] || fail "the stop took ${took}s, more than ${MAX_STOP_SECONDS}s"

logs="$(docker logs "$API" 2>&1)"
for line in 'SIGTERM received' 'Graceful stop:' 'Closed'; do
  printf '%s' "$logs" | grep -q "$line" || fail "the log has no \"$line\""
done

say "OK: the application is PID 1, drained and closed on SIGTERM in ${took}s, exit code 0"
