import { Pool } from 'pg';
import { applyMigrations, loadConfig } from '../src/server.js';

const config = loadConfig();
if (!config.isProduction) {
  throw new Error('The explicit migration command is reserved for production deployments.');
}
if (config.databaseMode !== 'postgres') {
  throw new Error('Production schema migrations require DATABASE_MODE=postgres.');
}

const pool = new Pool({ connectionString: config.databaseUrl });
try {
  await applyMigrations(pool);
  console.info('Production database migrations completed.');
} catch (error) {
  console.error('Production database migration failed:', error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
