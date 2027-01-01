import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp, generateSlots, loadConfig, runStartupDatabaseTasks } from '../src/server.js';

const frontendOrigin = 'https://eringlenwellness.ca';
const staffApiToken = 'test-only-staff-token-with-enough-length';

class FakeDatabase {
  constructor({ failHealth = false } = {}) {
    this.failHealth = failHealth;
    this.appointments = [];
    this.services = [
      {
        id: 'swedish-massage', name: 'Swedish / Deep Tissue',
        durationsMinutes: [20, 30, 45, 60, 90], bufferMinutes: 15,
        rates: [20, 30, 45, 60, 90].map((durationMinutes, index) => ({
          durationMinutes, priceCents: [5000, 7000, 9000, 10800, 15000][index], currency: 'CAD'
        }))
      },
      {
        id: 'lymphatic-drainage-massage', name: 'Lymphatic Drainage Massage',
        durationsMinutes: [20, 45, 60, 90], bufferMinutes: 15,
        rates: [20, 45, 60, 90].map((durationMinutes, index) => ({
          durationMinutes, priceCents: [5000, 12000, 15000, 20000][index], currency: 'CAD'
        }))
      },
      {
        id: 'hot-stone-therapy', name: 'Hot Stone Therapy',
        durationsMinutes: [60, 90], bufferMinutes: 15,
        rates: [60, 90].map((durationMinutes, index) => ({
          durationMinutes, priceCents: [13800, 19500][index], currency: 'CAD'
        }))
      },
      {
        id: 'cupping-therapy', name: 'Cupping Therapy',
        durationsMinutes: [60, 90], bufferMinutes: 15,
        rates: [60, 90].map((durationMinutes, index) => ({
          durationMinutes, priceCents: [12800, 18000][index], currency: 'CAD'
        }))
      }
    ];
  }

  async query(sql, params = []) {
    if (sql.includes('SELECT 1')) {
      if (this.failHealth) throw new Error('internal connection detail');
      return { rows: [{ '?column?': 1 }] };
    }

    if (sql.includes('FROM services')) {
      if (sql.includes('WHERE s.id = $1') || sql.includes('WHERE id = $1')) {
        return { rows: this.services.filter(service => service.id === params[0]) };
      }
      return { rows: this.services };
    }

    if (sql.includes('FROM weekly_availability')) {
      return { rows: params[0] === 2 ? [{
        opensAt: '10:00:00',
        closesAt: '20:00:00',
        slotIntervalMinutes: 30
      }] : [] };
    }

    if (sql.includes("UPDATE appointments SET status = 'expired'")) {
      return { rows: [] };
    }

    if (sql.includes('FROM google_calendar_connection')) {
      return { rows: [] };
    }

    if (sql.includes('INSERT INTO appointments')) {
      const [id, name, email, phone, serviceId, duration, date, time, buffer] = params;
      const start = timeToMinutes(time);
      const end = start + duration + buffer;
      const conflict = this.appointments.some(appointment =>
        appointment.date === date
        && ['pending', 'confirmed'].includes(appointment.status)
        && start < timeToMinutes(appointment.endTime)
        && end > timeToMinutes(appointment.time));
      if (conflict) {
        const error = new Error('overlap');
        error.code = '23P01';
        throw error;
      }

      const appointment = {
        id,
        name,
        email,
        phone,
        serviceId,
        duration,
        buffer,
        date,
        time,
        endTime: minutesToTime(end),
        status: 'pending'
      };
      this.appointments.push(appointment);
      return { rows: [{ id, status: 'pending' }] };
    }

    if (sql.includes('SELECT id, client_name AS name')) {
      const [status] = params;
      return {
        rows: this.appointments
          .filter(appointment => status === null || appointment.status === status)
          .map(appointment => ({
            id: appointment.id,
            name: appointment.name,
            email: appointment.email,
            phone: appointment.phone,
            status: appointment.status
          }))
      };
    }

    if (sql.includes('SELECT id, status, to_char(start_at')) {
      const appointment = this.appointments.find(item => item.id === params[0]);
      return {
        rows: appointment ? [{
          id: appointment.id,
          status: appointment.status,
          startDate: appointment.date,
          startTime: appointment.time,
          endDate: appointment.date,
          endTime: appointment.endTime
        }] : []
      };
    }

    if (sql.includes('to_char(start_at,') && sql.includes('FROM appointments')) {
      const date = params[0];
      return {
        rows: this.appointments
          .filter(appointment =>
            appointment.date === date
            && ['pending', 'confirmed'].includes(appointment.status))
          .map(appointment => ({
            startAt: appointment.time,
            endAt: appointment.endTime
          }))
      };
    }

    if (sql.includes('SELECT id, status FROM appointments')) {
      const appointment = this.appointments.find(item => item.id === params[0]);
      return { rows: appointment ? [{ id: appointment.id, status: appointment.status }] : [] };
    }

    if (sql.includes('UPDATE appointments') && sql.includes('SET status = $2')) {
      const appointment = this.appointments.find(item => item.id === params[0]);
      if (!appointment || appointment.status !== 'pending') return { rows: [] };
      appointment.status = params[1];
      return { rows: [{ id: appointment.id, status: appointment.status }] };
    }

    if (sql.includes('SELECT client_email FROM appointments')) {
      const appointment = this.appointments.find(item => item.id === params[0]);
      return { rows: appointment ? [{ client_email: appointment.email }] : [] };
    }

    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql) || sql.includes('pg_advisory_xact_lock')) {
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL in test: ${sql}`);
  }

  async connect() {
    return {
      query: (sql, params) => this.query(sql, params),
      release() {}
    };
  }
}

function timeToMinutes(time) {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

function minutesToTime(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function createTestApp({ database = new FakeDatabase(), bookingEnabled = true } = {}) {
  return buildApp({
    config: { frontendOrigin, bookingEnabled, staffApiToken },
    database,
    logger: false
  });
}

const browserHeaders = { origin: frontendOrigin };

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
  const app = await createTestApp({ database: new FakeDatabase({ failHealth: true }) });
  try {
    const response = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { status: 'error', database: 'unavailable' });
    assert.equal(response.body.includes('internal connection detail'), false);
  } finally {
    await app.close();
  }
});

test('API rejects missing or unapproved browser origins', async () => {
  const app = await createTestApp();
  try {
    for (const origin of [undefined, 'https://unapproved.example']) {
      const headers = origin ? { origin } : {};
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/services',
        headers
      });
      assert.equal(response.statusCode, 403);
    }
  } finally {
    await app.close();
  }
});

test('booking availability endpoint reports whether requests are enabled', async () => {
  const app = await createTestApp({ bookingEnabled: false });
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/booking-status',
      headers: browserHeaders
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { enabled: false });
    assert.equal(response.headers['cache-control'], 'no-store');
  } finally {
    await app.close();
  }
});

test('availability is calculated in half-hour intervals and session duration must fit', async () => {
  const app = await createTestApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/availability?date=2030-01-15&serviceId=swedish-massage&durationMinutes=90',
      headers: browserHeaders
    });
    assert.equal(response.statusCode, 200);
    const { slots } = response.json();
    assert.equal(slots[0].time, '10:00');
    assert.equal(slots.at(-1).time, '18:00');
    assert.equal(slots.at(-1).endAt, '2030-01-15T19:30:00');
    assert.equal(slots.at(-1).blockedUntil, '2030-01-15T19:45:00');
  } finally {
    await app.close();
  }
});

test('20-minute duration is available and accepted for appointment requests', async () => {
  const app = await createTestApp({ bookingEnabled: true });
  try {
    const availability = await app.inject({
      method: 'GET',
      url: '/api/v1/availability?date=2030-01-15&serviceId=swedish-massage&durationMinutes=20',
      headers: browserHeaders
    });
    assert.equal(availability.statusCode, 200);
    assert.equal(availability.json().slots[0].time, '10:00');
    assert.equal(availability.json().slots[0].endAt, '2030-01-15T10:20:00');
    assert.equal(availability.json().slots[0].blockedUntil, '2030-01-15T10:35:00');

    const request = await app.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { ...browserHeaders, 'content-type': 'application/json' },
      payload: {
        name: 'Alex Example',
        email: 'alex@example.invalid',
        phone: '647-555-0100',
        date: '2030-01-15',
        time: '10:00',
        serviceId: 'swedish-massage',
        durationMinutes: 20
      }
    });
    assert.equal(request.statusCode, 201);
    assert.equal(request.json().status, 'pending');
  } finally {
    await app.close();
  }
});

test('booking requests are feature-gated and validated', async () => {
  const disabled = await createTestApp({ bookingEnabled: false });
  try {
    const response = await disabled.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { ...browserHeaders, 'content-type': 'application/json' },
      payload: {
        name: 'Test Patient',
        email: 'alex@example.invalid',
        phone: '647-555-0100',
        date: '2030-01-15',
        time: '10:00',
        serviceId: 'swedish-massage',
        durationMinutes: 60
      }
    });
    assert.equal(response.statusCode, 503);
  } finally {
    await disabled.close();
  }

  const app = await createTestApp();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { ...browserHeaders, 'content-type': 'application/json' },
      payload: {
        name: 'Test Patient',
        email: 'alex@example.invalid',
        phone: '647-555-0100',
        date: '2030-01-15',
        time: '10:00',
        serviceId: 'swedish-massage',
        durationMinutes: 60,
        notes: 'must not be accepted'
      }
    });
    assert.equal(response.statusCode, 400);

    const whitespaceName = await app.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { ...browserHeaders, 'content-type': 'application/json' },
      payload: {
        name: '   ',
        email: 'alex@example.invalid',
        phone: '647-555-0100',
        date: '2030-01-15',
        time: '10:00',
        serviceId: 'swedish-massage',
        durationMinutes: 60
      }
    });
    assert.equal(whitespaceName.statusCode, 400);
  } finally {
    await app.close();
  }
});

test('pending requests reserve slots and staff can approve them using the staff token', async () => {
  const database = new FakeDatabase();
  const app = await createTestApp({ database });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { ...browserHeaders, 'content-type': 'application/json' },
      payload: {
        name: 'Alex Example',
        email: 'alex@example.invalid',
        phone: '647-555-0100',
        date: '2030-01-15',
        time: '10:00',
        serviceId: 'swedish-massage',
        durationMinutes: 60
      }
    });
    assert.equal(created.statusCode, 201);
    const requestId = created.json().requestId;
    assert.equal(created.json().status, 'pending');

    const availability = await app.inject({
      method: 'GET',
      url: '/api/v1/availability?date=2030-01-15&serviceId=swedish-massage&durationMinutes=30',
      headers: browserHeaders
    });
    assert.equal(availability.json().slots.some(slot => slot.time === '10:30'), false);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { ...browserHeaders, 'content-type': 'application/json' },
      payload: {
        name: 'Jamie Example',
        email: 'jamie@example.invalid',
        phone: '647-555-0101',
        date: '2030-01-15',
        time: '10:30',
        serviceId: 'swedish-massage',
        durationMinutes: 30
      }
    });
    assert.equal(duplicate.statusCode, 409);

    const unauthorized = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/appointment-requests',
      headers: browserHeaders
    });
    assert.equal(unauthorized.statusCode, 401);

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/appointment-requests?status=pending',
      headers: { ...browserHeaders, authorization: `Bearer ${staffApiToken}` }
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().appointmentRequests.length, 1);

    const approved = await app.inject({
      method: 'PATCH',
      url: `/api/v1/staff/appointment-requests/${requestId}`,
      headers: {
        ...browserHeaders,
        authorization: `Bearer ${staffApiToken}`,
        'content-type': 'application/json'
      },
      payload: { status: 'confirmed' }
    });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().appointmentRequest.status, 'confirmed');
  } finally {
    await app.close();
  }
});

test('public booking submissions are rate limited', async () => {
  const app = await createTestApp();
  try {
    const makeRequest = index => app.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { ...browserHeaders, 'content-type': 'application/json' },
      payload: {
        name: `Example Person ${index}`,
        email: `person${index}@example.invalid`,
        phone: '647-555-0100',
        date: '2030-01-15',
        time: minutesToTime(600 + ((index - 1) * 60)),
        serviceId: 'swedish-massage',
        durationMinutes: 30
      }
    });

    for (let index = 1; index <= 5; index += 1) {
      assert.equal((await makeRequest(index)).statusCode, 201);
    }
    assert.equal((await makeRequest(6)).statusCode, 429);
  } finally {
    await app.close();
  }
});

test('slot generation excludes past and overlapping appointments', () => {
  const slots = generateSlots({
    date: '2030-01-15',
    durationMinutes: 60,
    bufferMinutes: 0,
    availability: [{ opensAt: '10:00:00', closesAt: '12:00:00', slotIntervalMinutes: 30 }],
    busy: [{ startAt: '10:30:00', endAt: '11:00:00' }],
    now: { date: '2030-01-15', time: '10:00' }
  });
  assert.deepEqual(slots.map(slot => slot.time), ['11:00']);
});

test('configuration validates frontend origin and port', async () => {
  assert.throws(
    () => loadConfig({ FRONTEND_ORIGIN: 'http://eringlenwellness.ca' }),
    /HTTPS, except for localhost/
  );
  assert.throws(
    () => loadConfig({ FRONTEND_ORIGIN: 'https://eringlenwellness.ca/path' }),
    /HTTPS, except for localhost/
  );
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'production',
      FRONTEND_ORIGIN: 'http://localhost:8000'
    }),
    /HTTPS, except for localhost/
  );
  assert.equal(loadConfig({
    NODE_ENV: 'development',
    DATABASE_MODE: 'pglite',
    FRONTEND_ORIGIN: 'http://localhost:8000',
    HOST: '127.0.0.1',
    DEV_SEED_USERS: 'true',
    ENABLE_CLINICAL_FEATURES: 'true',
    CLINICAL_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64')
  }).databaseMode, 'pglite');
  assert.throws(
    () => loadConfig({ NODE_ENV: 'development', DATABASE_MODE: 'pglite', DEV_SEED_USERS: 'true' }),
    /TEST_MODE and DEV_SEED_USERS are allowed only/
  );
  const productionConfig = loadConfig({
    NODE_ENV: 'production',
    FRONTEND_ORIGIN: 'https://eringlenwellness.ca',
    DATABASE_MODE: 'postgres',
    DATABASE_URL: 'postgres://clinic:fictional@localhost:5432/clinic'
  });
  assert.equal(productionConfig.runMigrationsAtStartup, false);
  assert.equal(productionConfig.seedDevelopmentUsers, false);
  let productionStartupSqlCalls = 0;
  await runStartupDatabaseTasks({
    pg: { query: async () => { productionStartupSqlCalls += 1; } },
    clinicSecurity: { encrypt: () => { throw new Error('Production startup must not seed clients.'); } },
    log: { info: () => {} }
  }, productionConfig);
  assert.equal(productionStartupSqlCalls, 0);
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'production',
      FRONTEND_ORIGIN: 'https://eringlenwellness.ca',
      DATABASE_MODE: 'postgres',
      TEST_MODE: 'true'
    }),
    /PGlite bound to localhost/
  );
  const testModeConfig = loadConfig({
    NODE_ENV: 'development',
    DATABASE_MODE: 'pglite',
    FRONTEND_ORIGIN: 'http://localhost:8080',
    HOST: '127.0.0.1',
    TEST_MODE: 'true',
    ENABLE_CLINICAL_FEATURES: 'true',
    CLINICAL_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64')
  });
  assert.equal(testModeConfig.seedDevelopmentUsers, true);
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', DATABASE_MODE: 'pglite' }),
    /local development only/
  );
  assert.throws(() => loadConfig({ PORT: '70000' }), /PORT must be/);
  assert.throws(
    () => loadConfig({ SMTP_HOST: 'smtp.example.invalid' }),
    /SMTP_HOST and SMTP_FROM must be configured together/
  );
  assert.throws(
    () => loadConfig({ SMTP_USER: 'mailer', SMTP_PASSWORD: '' }),
    /SMTP_USER and SMTP_PASSWORD must be configured together/
  );
  assert.throws(
    () => loadConfig({ ENABLE_BOOKING_REQUESTS: 'true' }),
    /STAFF_API_TOKEN must be configured/
  );
  assert.throws(
    () => loadConfig({ STAFF_API_TOKEN: 'short' }),
    /at least 32 characters/
  );
  assert.throws(
    () => loadConfig({ GOOGLE_CLIENT_ID: 'client-id' }),
    /must be configured together/
  );
  assert.throws(
    () => loadConfig({
      GOOGLE_CLIENT_ID: 'client-id',
      GOOGLE_CLIENT_SECRET: 'client-secret',
      GOOGLE_REDIRECT_URI: 'https://api.example.test/callback'
    }),
    /32-byte key/
  );
  assert.equal(loadConfig({
    NODE_ENV: 'development',
    FRONTEND_ORIGIN: 'http://localhost:8000',
    GOOGLE_CLIENT_ID: 'client-id',
    GOOGLE_CLIENT_SECRET: 'client-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:3000/api/v1/calendar/oauth/callback',
    GOOGLE_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64')
  }).googleTokenEncryptionKey.length, 32);
});
