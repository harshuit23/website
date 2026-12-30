import Fastify from 'fastify';
import cors from '@fastify/cors';
import postgres from '@fastify/postgres';
import { pathToFileURL } from 'node:url';

export function loadConfig(env = process.env) {
  const frontendOrigin = env.FRONTEND_ORIGIN || 'https://eringlenwellness.ca';
  let parsedOrigin;

  try {
    parsedOrigin = new URL(frontendOrigin);
  } catch {
    throw new Error('FRONTEND_ORIGIN must be a valid origin URL.');
  }

  if (parsedOrigin.origin !== frontendOrigin || parsedOrigin.protocol !== 'https:') {
    throw new Error('FRONTEND_ORIGIN must be an HTTPS origin without a path.');
  }

  return {
    frontendOrigin,
    databaseUrl: env.DATABASE_URL || 'postgres://eringlen:eringlen@localhost:5432/eringlen',
    host: env.HOST || '0.0.0.0',
    port: Number(env.PORT || 3000)
  };
}

export async function buildApp({ config = loadConfig(), database } = {}) {
  const app = Fastify({ logger: true });

  await app.register(cors, {
    origin: config.frontendOrigin,
    methods: ['GET', 'OPTIONS']
  });

  if (database) {
    app.decorate('pg', database);
  } else {
    await app.register(postgres, { connectionString: config.databaseUrl });
  }

  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) return;

    if (request.headers.origin !== config.frontendOrigin) {
      return reply.code(403).send({ error: 'Origin not allowed' });
    }
  });

  app.get('/health', async (_request, reply) => {
    try {
      await app.pg.query('SELECT 1');
      return { status: 'ok', database: 'connected' };
    } catch (error) {
      app.log.error({ err: error }, 'Database health check failed');
      return reply.code(503).send({ status: 'error', database: 'unavailable' });
    }
  });

  app.get('/api/v1/demo', async () => ({
    demo: true,
    services: ['Swedish Massage', 'Deep Tissue Massage', 'Hot Stone Therapy'],
    example: {
      name: 'Alex Example',
      email: 'alex@example.invalid',
      appointmentDate: '2030-01-15T10:00:00-05:00'
    }
  }));

  return app;
}

async function start() {
  const config = loadConfig();
  const app = await buildApp({ config });

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    app.log.error(error);
    await app.close();
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await start();
}
