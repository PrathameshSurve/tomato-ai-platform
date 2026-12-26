import { config, getPool, runMigrations } from '@tomato/shared';
import { buildGatewayServer } from './server.js';

async function main() {
  const pool = getPool();
  const { pgvector } = await runMigrations(pool);
  const app = await buildGatewayServer();

  await app.listen({ port: config.gatewayPort, host: '0.0.0.0' });
  app.log.info(
    { port: config.gatewayPort, pgvector, evalHooks: config.enableEvalHooks, mock: config.enableMockProviders },
    'Tomato AI Gateway listening'
  );
}

main().catch((err) => {
  console.error('Gateway startup failed:', err);
  process.exit(1);
});
