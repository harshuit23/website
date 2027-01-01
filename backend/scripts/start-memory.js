import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const serverPath = fileURLToPath(new URL('../src/server.js', import.meta.url));
const child = spawn(process.execPath, [serverPath], {
  env: {
    ...process.env,
    DATABASE_MODE: 'pglite',
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    TEST_MODE: 'true',
    FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN || 'http://localhost:8080'
  },
  stdio: 'inherit'
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}

child.on('error', error => {
  console.error('Could not start the local in-memory API:', error);
  process.exitCode = 1;
});

child.on('exit', (code, signal) => {
  process.exitCode = signal ? 1 : code ?? 1;
});
