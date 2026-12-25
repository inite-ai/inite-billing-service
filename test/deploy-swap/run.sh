#!/usr/bin/env bash
# Reproduces a production deploy of the two app containers behind a Traefik
# configured like the host's (v3.0, docker provider, exposedByDefault=false,
# buffered JSON access log), under a constant request load, and checks that
# no request failed.
#
#   test/deploy-swap/run.sh swap 3      three deploys with deploy/gapless-swap.sh,
#                                       then two deploys that must fail
#   test/deploy-swap/run.sh inplace 1   one deploy the old way: compose
#                                       recreates the containers in place
#                                       (counts only, nothing is asserted)
#   FIRST_COMPOSE=test/deploy-swap/compose.before-swap.yml test/deploy-swap/run.sh swap 1
#                                       the first swap on a host that still
#                                       runs the containers of the old file
#
# It uses deploy/docker-compose.prod.yml itself (labels, healthchecks) with
# the images replaced by stand-ins (standin.js on node:20-alpine): silent
# while they "boot", graceful on SIGTERM, answering with the revision they
# were deployed as. No database: what a migration does is not part of this.
#
# In swap mode it exits non-zero unless, for every deploy: the edge answers
# with the new revision afterwards, each service has exactly one container
# and it carries the live name; a new container that never becomes healthy
# and a failing one-off step both make the swap exit 1 with the previous
# revision still serving; and no request through the edge failed in the
# whole run (a caller by container name may miss a name lookup while the
# name moves: counted, and limited to 5 per deploy).
#
# Needs docker, a compose CLI (COMPOSE=... to choose), node 20+, curl,
# openssl. Ports 28443 and 28080 on loopback. Everything it starts is named
# bill-gapless-* and removed on exit (KEEP=1 leaves it).
set -euo pipefail

MODE=${1:-swap}
ROUNDS=${2:-3}
RPS=${RPS:-20}
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
SWAP="$REPO/deploy/gapless-swap.sh"
PROJECT=bill-gapless
WORK="$(mktemp -d)/$PROJECT"
OUT="${OUT:-$WORK/result}"
NETWORK=bill-gapless-edge
TRAEFIK=bill-gapless-traefik
API_NAME=bill-gapless-api
WEB_NAME=bill-gapless-web
HOST=billing.inite.ai
if [ -n "${COMPOSE:-}" ]; then read -r -a DC <<<"$COMPOSE"; elif docker compose version >/dev/null 2>&1; then DC=(docker compose); else DC=(docker-compose); fi
export COMPOSE="${DC[*]}"
[ -z "${FIRST_COMPOSE:-}" ] || FIRST_COMPOSE="$(cd "$(dirname "$FIRST_COMPOSE")" && pwd)/$(basename "$FIRST_COMPOSE")"

mkdir -p "$WORK" "$OUT"
# The old compose file, with its fixed container names replaced by this
# reproduction's.
legacy_compose() {
  sed -e "s/container_name: inite-billing-service/container_name: $API_NAME/" \
    -e "s/container_name: inite-billing-frontend/container_name: $WEB_NAME/" \
    "${FIRST_COMPOSE:-$HERE/compose.before-swap.yml}"
}
cp "$REPO/deploy/docker-compose.prod.yml" "$WORK/docker-compose.yml"
cd "$WORK"

LOAD_PID=""
cleanup() {
  [ -z "$LOAD_PID" ] || kill "$LOAD_PID" 2>/dev/null || true
  [ "${KEEP:-}" != 1 ] || { echo "KEEP=1: left running, files in $WORK"; return; }
  docker rm -f bill-gapless-load bill-gapless-dockerapi "$TRAEFIK" >/dev/null 2>&1 || true
  # Only this reproduction's own compose project, by its label.
  docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# SUBNET=10.213.77.0/24 names the network's subnet on a machine whose docker
# address pools are used up.
docker network create ${SUBNET:+--subnet "$SUBNET"} "$NETWORK" >/dev/null

for v in DOCKERHUB_USERNAME BILLING_API_TAG BILLING_WEB_TAG DATABASE_URL REDIS_URL OAUTH_CLIENT_SECRET ANTHROPIC_API_KEY; do
  echo "$v=unused"
done > .env
# The compose file's network is the host's `traefik-global`; here it is this
# reproduction's own. (The containers' `traefik.docker.network` label still
# says traefik-global: Traefik logs that and uses their only network.)
cat > docker-compose.override.yml <<YAML
services:
  billing-service:
    image: node:20-alpine
    user: root
    command: ["node", "/standin.js"]
    volumes: ["$HERE/standin.js:/standin.js:ro"]
    environment:
      - BOOT_DELAY_MS=\${API_BOOT_DELAY_MS:-6000}
      - NEVER_BOOT=\${API_NEVER_BOOT:-}
      - DEPLOY_REV=\${DEPLOY_REV:-0}
  billing-frontend:
    image: node:20-alpine
    user: root
    command: ["node", "/standin.js"]
    volumes: ["$HERE/standin.js:/standin.js:ro"]
    environment:
      - PORT=3001
      - BOOT_DELAY_MS=\${WEB_BOOT_DELAY_MS:-2500}
      - DEPLOY_REV=\${DEPLOY_REV:-0}
networks:
  traefik-global:
    name: $NETWORK
YAML

# The host's Traefik: same major.minor, same provider settings, same access
# log. It is limited to this reproduction's project so that other containers
# on this machine stay out of it. It serves a certificate for the host name
# that the load and the probes trust (nothing skips certificate validation).
mkdir -p tls
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout tls/key.pem -out tls/cert.pem \
  -subj "/CN=$HOST" -addext "subjectAltName=DNS:$HOST" 2>/dev/null
chmod 644 tls/key.pem
printf 'tls:\n  certificates:\n    - certFile: /tls/cert.pem\n      keyFile: /tls/key.pem\n' > tls/tls.yml
ENDPOINT=()
engine_major=$(docker version -f '{{.Server.Version}}' | cut -d. -f1)
if [ "${engine_major:-0}" -ge 29 ]; then
  # docker-api-proxy.js: Traefik 3.0 and a Docker Engine 29+ do not speak.
  docker run -d --name bill-gapless-dockerapi --network "$NETWORK" --user root \
    -v /var/run/docker.sock:/var/run/docker.sock -v "$HERE/docker-api-proxy.js:/proxy.js:ro" \
    node:20-alpine node /proxy.js >/dev/null
  ENDPOINT=(--providers.docker.endpoint=tcp://bill-gapless-dockerapi:2375)
fi
docker run -d --name "$TRAEFIK" --network "$NETWORK" \
  -p 127.0.0.1:28443:443 -p 127.0.0.1:28080:80 \
  -v /var/run/docker.sock:/var/run/docker.sock:ro -v "$WORK/tls:/tls:ro" \
  "${TRAEFIK_IMAGE:-traefik:v3.0}" --providers.file.directory=/tls \
  --accesslog=true --accesslog.filepath=/tmp/access.log --accesslog.format=json --accesslog.bufferingsize=100 \
  --log.level=INFO --providers.docker=true --providers.docker.exposedbydefault=false \
  "--providers.docker.constraints=Label(\`com.docker.compose.project\`,\`$PROJECT\`)" \
  ${ENDPOINT[@]+"${ENDPOINT[@]}"} \
  --entrypoints.web.address=:80 --entrypoints.websecure.address=:443 >/dev/null

# The curl of the swap's probes reaches this Traefik under the real host name.
export PROBE_CURL_ARGS="--cacert $WORK/tls/cert.pem --resolve $HOST:28443:127.0.0.1"
FAILED=0
bad() { echo "FAIL: $*"; FAILED=1; }

swap_one() { # service name [more arguments of the swap]
  DEPLOY_REV=$REV "$SWAP" --service "$1" --name "$2" --project-dir "$WORK" \
    --traefik "$TRAEFIK" --health-timeout "${HEALTH_TIMEOUT:-180}" --stop-grace 10 --settle "${SETTLE:-3}" "${@:3}"
}
deploy() {
  REV=$1
  if [ "$MODE" = swap ]; then
    swap_one billing-service "$API_NAME" --probe-url "https://$HOST:28443/health" --pre 'echo "one-off step ran"'
    swap_one billing-frontend "$WEB_NAME" --probe-url "https://$HOST:28443/"
  else
    # What deploy.yml did before: compose replaces each container in place.
    DEPLOY_REV=$REV "${DC[@]}" up -d --no-deps --force-recreate billing-service billing-frontend
    for c in "$API_NAME" "$WEB_NAME"; do
      for _ in $(seq 1 180); do
        [ "$(docker inspect -f '{{.State.Health.Status}}' "$c" 2>/dev/null)" = healthy ] && break
        sleep 1
      done
    done
  fi
}
# The revision the edge answers with on a path.
rev_at() {
  # shellcheck disable=SC2086 # PROBE_CURL_ARGS is a list of curl arguments
  curl -s -m 10 $PROBE_CURL_ARGS "https://$HOST:28443$1" | sed -n 's/.*"rev":"\([^"]*\)".*/\1/p'
}
containers_of() {
  docker ps -a --filter "label=com.docker.compose.project=$PROJECT" \
    --filter "label=com.docker.compose.service=$1" --format '{{.Names}}'
}
# After a deploy: revision $1 answers on both routes, and each service has one
# container, under the live name.
check_state() {
  local want=$1 got
  got=$(rev_at /health); [ "$got" = "$want" ] || bad "/health answers revision \"$got\", expected $want"
  got=$(rev_at /); [ "$got" = "$want" ] || bad "/ answers revision \"$got\", expected $want"
  got=$(containers_of billing-service | tr '\n' ' ')
  [ "$got" = "$API_NAME " ] || bad "billing-service containers: \"$got\", expected only $API_NAME"
  got=$(containers_of billing-frontend | tr '\n' ' ')
  [ "$got" = "$WEB_NAME " ] || bad "billing-frontend containers: \"$got\", expected only $WEB_NAME"
}

echo "== first start"
if [ "$MODE" != swap ] || [ -n "${FIRST_COMPOSE:-}" ]; then
  # Start the old way from the old compose file. In swap mode the deploys
  # that follow use the current file; in place they keep the old one.
  legacy_compose > docker-compose.yml
  REV=0
  DEPLOY_REV=0 "${DC[@]}" up -d --no-deps billing-service billing-frontend
  [ "$MODE" != swap ] || cp "$REPO/deploy/docker-compose.prod.yml" docker-compose.yml
else
  deploy 0
fi
for _ in $(seq 1 90); do
  [ "$(rev_at /health)" = 0 ] && [ "$(rev_at /)" = 0 ] && break
  sleep 1
done
[ "$(rev_at /health)" = 0 ] || { echo "FAIL: the first start does not answer"; exit 1; }

TARGETS=$(cat <<JSON
[
 {"name":"api /health","url":"https://127.0.0.1:28443/health","host":"$HOST","rps":$RPS},
 {"name":"api /v1/slow (300 ms)","url":"https://127.0.0.1:28443/v1/slow","host":"$HOST","rps":$RPS},
 {"name":"page /","url":"https://127.0.0.1:28443/","host":"$HOST","rps":$RPS}
]
JSON
)
TARGETS="$TARGETS" CA_FILE="$WORK/tls/cert.pem" OUT="$OUT/edge.json" node "$HERE/load.mjs" > /dev/null &
LOAD_PID=$!
# A caller inside the docker network that reaches the API by its container
# name, a new connection per request.
docker run -d --name bill-gapless-load --network "$NETWORK" -v "$HERE/load.mjs:/load.mjs:ro" \
  -e TARGETS="[{\"name\":\"internal http://$API_NAME:3000/health\",\"url\":\"http://$API_NAME:3000/health\",\"rps\":20,\"keepAlive\":false}]" \
  node:20-alpine node /load.mjs >/dev/null
sleep 5

for i in $(seq 1 "$ROUNDS"); do
  echo "== deploy $i of $ROUNDS ($MODE)"
  deploy "$i"
  [ "$MODE" != swap ] || check_state "$i"
  sleep 5
done

if [ "$MODE" = swap ]; then
  live=$(docker inspect -f '{{.Id}}' "$API_NAME")
  REV=bad

  echo "== a deploy whose new container never becomes healthy (must fail, revision $ROUNDS keeps serving)"
  if API_NEVER_BOOT=1 HEALTH_TIMEOUT=15 swap_one billing-service "$API_NAME" --probe-url "https://$HOST:28443/health"; then
    bad "the swap of a container that never becomes healthy exited 0"
  fi
  check_state "$ROUNDS"
  [ "$(docker inspect -f '{{.Id}}' "$API_NAME")" = "$live" ] || bad "the live container was replaced by a failed deploy"

  echo "== a deploy whose one-off step fails (must fail, nothing starts)"
  if swap_one billing-service "$API_NAME" --probe-url "https://$HOST:28443/health" --pre 'exit 3'; then
    bad "the swap exited 0 after its one-off step failed"
  fi
  check_state "$ROUNDS"
  [ "$(docker inspect -f '{{.Id}}' "$API_NAME")" = "$live" ] || bad "the live container was replaced by a failed deploy"
  sleep 3
fi

kill -TERM "$LOAD_PID"; wait "$LOAD_PID" 2>/dev/null || true; LOAD_PID=""
docker stop -t 10 bill-gapless-load >/dev/null
docker logs bill-gapless-load > "$OUT/internal.json" 2>/dev/null
echo "== result ($MODE, $ROUNDS deploys, $RPS requests/s per edge target)"
# shellcheck disable=SC2016 # the script below is JavaScript, not shell
read -r EDGE_FAILED NAME_FAILED NAME_OTHER < <(node -e '
  const fs = require("fs");
  const n = { "edge.json": 0, "internal.json": 0 };
  let sent = 0, other = 0;
  for (const f of Object.keys(n)) {
    for (const s of JSON.parse(fs.readFileSync(process.argv[1] + "/" + f, "utf8")).summary) {
      sent += s.sent; n[f] += s.failed;
      if (f === "internal.json") other += s.failed - (new Map(s.counts).get("ENOTFOUND") || 0);
      console.error(`${s.name}: sent ${s.sent}, failed ${s.failed} ${s.counts.map(([k, v]) => `${k}:${v}`).join(" ")}`);
    }
  }
  console.error(`total: sent ${sent}, failed at the edge ${n["edge.json"]}, failed by container name ${n["internal.json"]}`);
  console.log(n["edge.json"], n["internal.json"], other);' "$OUT")
if [ "$MODE" = swap ]; then
  [ "$EDGE_FAILED" = 0 ] || bad "$EDGE_FAILED requests failed at the edge during the swaps"
  # The live name moves by two renames. A caller on the docker network that
  # resolves it between them gets "not found" (docs/operations.md, Names):
  # that, a few times per swap, is the one failure this run accepts.
  [ "$NAME_OTHER" = 0 ] || bad "$NAME_OTHER requests by container name failed with something other than a name lookup"
  [ "$NAME_FAILED" -le $((ROUNDS * 5)) ] || bad "$NAME_FAILED name lookups failed, more than 5 per deploy"
  [ "$FAILED" = 0 ] || { echo "== FAILED"; exit 1; }
  echo "== PASSED"
fi
