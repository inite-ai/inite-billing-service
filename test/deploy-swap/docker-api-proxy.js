// Only for run.sh on a machine whose Docker Engine is 29 or newer: Traefik
// 3.0 asks the engine for API 1.24, which those engines refuse. This forwards
// Traefik's read-only calls to the socket under the engine's oldest API.
const http = require('http');

const version = process.env.ENGINE_API || '1.44';
http
  .createServer((req, res) => {
    const up = http.request(
      {
        socketPath: '/var/run/docker.sock',
        path: req.url.replace(/^\/v1\.\d+\//, `/v${version}/`),
        method: req.method,
        headers: req.headers,
      },
      (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      },
    );
    up.on('error', () => res.destroy());
    req.pipe(up);
  })
  .listen(2375, '0.0.0.0');
