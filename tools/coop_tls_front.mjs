// Local HTTPS terminator used by the same-origin co-op E2E; Tailscale Serve is the production front.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readFileSync } from 'node:fs';

export function startTlsFront({ port, upstream, key, cert }) {
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const proxy = http.request({ host: '127.0.0.1', port: upstream, method: req.method, path: req.url, headers: req.headers }, out => {
      res.writeHead(out.statusCode, out.statusMessage, out.headers);
      out.pipe(res);
    });
    proxy.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(proxy);
  });
  server.on('upgrade', (req, socket, head) => {
    const relay = net.connect(upstream, '127.0.0.1', () => {
      let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      relay.write(raw + '\r\n');
      if (head.length) relay.write(head);
      socket.pipe(relay).pipe(socket);
    });
    relay.on('error', () => socket.destroy());
    socket.on('error', () => relay.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server); });
  });
}
