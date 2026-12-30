import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp, loadConfig } from '../src/server.js';

const frontendOrigin = 'https://eringlenwellness.ca';

function createTestApp(database = { query: async () => ({ rows: [{ '?column?': 1 }] }) }) {
  return buildApp({ config: { frontendOrigin }, database });
}

test('health endpoint confirms database connectivity', async () => {
  const app = await createTestApp();

  try {
    const response = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: 'ok', database: 'connected' });
  } finally {
    await app.close();
  }
});

test('health endpoint reports unavailable database without leaking details', async () => {
  const app = await createTestApp({
    query: async () => {
      throw new Error('internal connection detail');
    }
  });

  try {
    const response = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { status: 'error', database: 'unavailable' });
    assert.equal(response.body.includes('internal connection detail'), false);
  } finally {
    await app.close();
  }
});

test('demo API is available only to the approved frontend origin', async () => {
  const app = await createTestApp();

  try {
    const allowed = await app.inject({
      method: 'GET',
      url: '/api/v1/demo',
      headers: { origin: frontendOrigin }
    });
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.headers['access-control-allow-origin'], frontendOrigin);
    assert.equal(allowed.json().demo, true);
    assert.equal(allowed.json().example.email, 'alex@example.invalid');

    for (const origin of ['https://unapproved.example', undefined]) {
      const headers = origin ? { origin } : {};
      const rejected = await app.inject({
        method: 'GET',
        url: '/api/v1/demo',
        headers
      });
      assert.equal(rejected.statusCode, 403);
    }
  } finally {
    await app.close();
  }
});

test('configuration rejects origins with a path or insecure protocol', async () => {
  assert.throws(
    () => loadConfig({ FRONTEND_ORIGIN: 'http://eringlenwellness.ca' }),
    /HTTPS origin/
  );
  assert.throws(
    () => loadConfig({ FRONTEND_ORIGIN: 'https://eringlenwellness.ca/path' }),
    /HTTPS origin/
  );
});
