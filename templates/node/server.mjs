import { createServer } from 'node:http';

const port = Number(process.env.PORT || 3000);
const payload = (path) => JSON.stringify(
  path === '/health'
    ? { status: 'healthy', runtime: 'node-26-lts' }
    : { service: 'servant', runtime: 'node-26-lts', status: 'ok', timestamp: new Date().toISOString() }
);

createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(payload(req.url));
}).listen(port, '0.0.0.0');
