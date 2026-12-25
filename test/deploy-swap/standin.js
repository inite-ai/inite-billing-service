// A stand-in for an app container in the swap reproduction (run.sh): it is
// silent for BOOT_DELAY_MS (migration + boot), then answers every path with the
// revision it was deployed as, and on SIGTERM finishes the requests in flight
// before it exits. NEVER_BOOT=1: it never listens (a release that cannot start).
const http = require('http');

const port = Number(process.env.PORT || 3000);
const bootDelay = Number(process.env.BOOT_DELAY_MS || 4000);
const rev = process.env.DEPLOY_REV || '0';

const server = http.createServer((req, res) => {
  const slow = req.url.startsWith('/v1/slow') ? 300 : 0;
  setTimeout(() => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', rev, path: req.url }));
  }, slow);
});

if (process.env.NEVER_BOOT !== '1') setTimeout(() => server.listen(port, '::'), bootDelay);
else setInterval(() => {}, 60_000);

process.on('SIGTERM', () => {
  // close() stops accepting and, since Node 19, ends idle keep-alive sockets;
  // busy ones end with their response.
  server.close(() => process.exit(0));
  setInterval(() => server.closeIdleConnections(), 200).unref();
});
