import Fastify from 'fastify';

const app = Fastify({ logger: false });
const port = Number(process.env.PORT || 3000);

app.get('/health', async () => ({
  status: 'healthy',
  runtime: 'node-26-fastify',
}));

app.get('/', async () => ({
  service: 'servant',
  runtime: 'node-26-fastify',
  status: 'ok',
  timestamp: new Date().toISOString(),
}));

await app.listen({ port, host: '0.0.0.0' });
