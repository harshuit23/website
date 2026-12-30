import assert from 'node:assert/strict';
import test from 'node:test';
import { createPGliteDatabase } from '../src/pglite-database.js';
import { applyMigrations, buildApp } from '../src/server.js';

const frontendOrigin = 'https://eringlenwellness.ca';
const staffApiToken = 'local-only-development-token-long-enough';

test('embedded PostgreSQL applies migrations and prevents concurrent overlapping requests', async () => {
  const database = await createPGliteDatabase();
  await applyMigrations(database);
  const app = await buildApp({
    config: {
      frontendOrigin,
      bookingEnabled: true,
      staffApiToken,
      databaseMode: 'pglite'
    },
    database,
    logger: false
  });

  try {
    const services = await app.inject({
      method: 'GET',
      url: '/api/v1/services',
      headers: { origin: frontendOrigin }
    });
    assert.equal(services.statusCode, 200);
    assert.equal(services.json().services.length, 4);
    assert.ok(services.json().services.every(service => service.durationsMinutes.includes(20)));

    const payload = {
      name: 'Alex Example',
      email: 'alex@example.invalid',
      phone: '647-555-0100',
      date: '2030-01-15',
      time: '10:00',
      serviceId: 'swedish-massage',
      durationMinutes: 60
    };
    const headers = {
      origin: frontendOrigin,
      'content-type': 'application/json'
    };
    const results = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/appointment-requests',
        headers,
        payload
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/appointment-requests',
        headers,
        payload: { ...payload, email: 'jamie@example.invalid' }
      })
    ]);

    assert.deepEqual(
      results.map(result => result.statusCode).sort(),
      [201, 409],
      results.map(result => `${result.statusCode}: ${result.body}`).join('\n')
    );

    const stored = await database.query(
      'SELECT count(*)::integer AS count FROM appointments WHERE status = $1',
      ['pending']
    );
    assert.equal(stored.rows[0].count, 1);
  } finally {
    await app.close();
    await database.end();
  }
});
