import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import postgres from '@fastify/postgres';
import rateLimit from '@fastify/rate-limit';

const TIME_ZONE = 'America/Toronto';
const MIGRATIONS_DIRECTORY = new URL('../migrations/', import.meta.url);

export function loadConfig(env = process.env) {
  const frontendOrigin = env.FRONTEND_ORIGIN || 'https://eringlenwellness.ca';
  let parsedOrigin;

  try {
    parsedOrigin = new URL(frontendOrigin);
  } catch {
    throw new Error('FRONTEND_ORIGIN must be a valid origin URL.');
  }

  const isProduction = env.NODE_ENV === 'production';
  const isLocalDevelopmentOrigin = !isProduction
    && parsedOrigin.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(parsedOrigin.hostname);
  if (
    parsedOrigin.origin !== frontendOrigin
    || (parsedOrigin.protocol !== 'https:' && !isLocalDevelopmentOrigin)
  ) {
    throw new Error('FRONTEND_ORIGIN must be HTTPS, except for localhost during development.');
  }

  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const staffApiToken = env.STAFF_API_TOKEN || '';
  const databaseMode = env.DATABASE_MODE || 'postgres';
  if (!['postgres', 'pglite'].includes(databaseMode)) {
    throw new Error('DATABASE_MODE must be either postgres or pglite.');
  }
  if (databaseMode === 'pglite' && env.NODE_ENV === 'production') {
    throw new Error('PGlite is for local development only; use PostgreSQL in production.');
  }
  if (staffApiToken && staffApiToken.length < 32) {
    throw new Error('STAFF_API_TOKEN must contain at least 32 characters.');
  }
  if (env.ENABLE_BOOKING_REQUESTS === 'true' && !staffApiToken) {
    throw new Error('STAFF_API_TOKEN must be configured before enabling booking requests.');
  }

  return {
    frontendOrigin,
    databaseUrl: env.DATABASE_URL || 'postgres://eringlen:eringlen@localhost:5432/eringlen',
    databaseMode,
    host: env.HOST || '0.0.0.0',
    port,
    bookingEnabled: env.ENABLE_BOOKING_REQUESTS === 'true',
    staffApiToken
  };
}

export async function buildApp({ config = loadConfig(), database, logger = true } = {}) {
  const app = Fastify({
    logger,
    bodyLimit: 8192,
    ajv: { customOptions: { removeAdditional: false } }
  });

  await app.register(cors, {
    origin: config.frontendOrigin,
    methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  });
  await app.register(rateLimit, { global: false });

  if (database) {
    app.decorate('pg', database);
  } else if (config.databaseMode === 'pglite') {
    throw new Error('Pass an initialized embedded database when DATABASE_MODE=pglite.');
  } else {
    await app.register(postgres, { connectionString: config.databaseUrl });
  }

  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) return;

    reply.header('Cache-Control', 'no-store');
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

  app.get('/api/v1/services', async (_request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT id, name, durations_minutes AS "durationsMinutes",
                buffer_minutes AS "bufferMinutes"
         FROM services WHERE active = TRUE ORDER BY name`
      );
      return { services: rows };
    } catch (error) {
      app.log.error({ err: error }, 'Could not load appointment services');
      return reply.code(503).send({ error: 'Services are temporarily unavailable' });
    }
  });

  app.get('/api/v1/booking-status', async () => ({
    enabled: config.bookingEnabled
  }));

  app.get('/api/v1/availability', {
    schema: {
      querystring: {
        type: 'object',
        required: ['date', 'serviceId', 'durationMinutes'],
        additionalProperties: false,
        properties: {
          date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          serviceId: { type: 'string', minLength: 1, maxLength: 80 },
          durationMinutes: { type: 'integer', minimum: 15, maximum: 240 }
        }
      }
    }
  }, async (request, reply) => {
    const date = request.query.date;
    if (!isValidDate(date) || date < getClinicDate()) {
      return reply.code(400).send({ error: 'Choose a valid date that is not in the past' });
    }

    try {
      const service = await getService(app.pg, request.query.serviceId);
      if (!service || !service.durationsMinutes.includes(request.query.durationMinutes)) {
        return reply.code(400).send({ error: 'The selected service or session duration is invalid' });
      }

      const slots = await getAvailableSlots(
        app.pg, date, request.query.durationMinutes, service.bufferMinutes
      );
      return { date, timeZone: TIME_ZONE, bufferMinutes: service.bufferMinutes, slots };
    } catch (error) {
      app.log.error({ err: error }, 'Could not calculate appointment availability');
      return reply.code(503).send({ error: 'Availability is temporarily unavailable' });
    }
  });

  app.post('/api/v1/appointment-requests', {
    config: {
      rateLimit: {
        max: 5,
        timeWindow: '15 minutes',
        keyGenerator: request => request.headers['cf-connecting-ip'] || request.ip
      }
    },
    schema: {
      body: {
        type: 'object',
        required: ['name', 'email', 'phone', 'date', 'time', 'serviceId', 'durationMinutes'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 2, maxLength: 120 },
          email: { type: 'string', format: 'email', maxLength: 254 },
          phone: { type: 'string', minLength: 7, maxLength: 30, pattern: '^[+()0-9 .-]+$' },
          date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' },
          serviceId: { type: 'string', minLength: 1, maxLength: 80 },
          durationMinutes: { type: 'integer', minimum: 15, maximum: 240 }
        }
      }
    }
  }, async (request, reply) => {
    if (!config.bookingEnabled) {
      return reply.code(503).send({ error: 'Online appointment requests are not enabled' });
    }

    const { name, email, phone, date, time, serviceId, durationMinutes } = request.body;
    if (!isValidDate(date) || date < getClinicDate() || !isValidTime(time)) {
      return reply.code(400).send({ error: 'Choose a valid future date and time' });
    }
    const clientName = name.trim();
    const clientEmail = email.trim().toLowerCase();
    const clientPhone = phone.trim();
    const phoneDigits = clientPhone.match(/\d/g) || [];
    if (clientName.length < 2 || phoneDigits.length < 7) {
      return reply.code(400).send({ error: 'Enter a valid name and phone number' });
    }

    try {
      await expirePendingRequests(app.pg);
      const service = await getService(app.pg, serviceId);
      if (!service || !service.durationsMinutes.includes(durationMinutes)) {
        return reply.code(400).send({ error: 'The selected service or session duration is invalid' });
      }

      const slots = await getAvailableSlots(app.pg, date, durationMinutes, service.bufferMinutes);
      if (!slots.some(slot => slot.time === time)) {
        return reply.code(409).send({ error: 'That appointment time is no longer available' });
      }

      const id = randomUUID();
      const { rows } = await app.pg.query(
        `INSERT INTO appointments
          (id, therapist_id, client_name, client_email, client_phone, service_id,
           duration_minutes, buffer_minutes, start_at, end_at, time_zone, status, expires_at)
         VALUES
          ($1::uuid, 1, $2, $3, $4, $5, $6::integer, $9::integer,
           $7::date + $8::time,
           $7::date + $8::time + (($6::integer + $9::integer) * interval '1 minute'),
           $10, 'pending', now() + interval '24 hours')
         RETURNING id, status`,
        [id, clientName, clientEmail, clientPhone, serviceId,
          durationMinutes, date, time, service.bufferMinutes, TIME_ZONE]
      );

      return reply.code(201).send({
        requestId: rows[0].id,
        status: rows[0].status,
        message: 'Your request is pending therapist approval.'
      });
    } catch (error) {
      if (error.code === '23P01') {
        return reply.code(409).send({ error: 'That appointment time was just requested by someone else' });
      }
      app.log.error({ err: error }, 'Could not create appointment request');
      return reply.code(503).send({ error: 'We could not submit the request. Please try again later.' });
    }
  });

  app.get('/api/v1/staff/appointment-requests', async (request, reply) => {
    if (!authorizeStaff(request, config.staffApiToken)) {
      return reply.code(config.staffApiToken ? 401 : 503)
        .send({ error: config.staffApiToken ? 'Staff authorization required' : 'Staff API is not configured' });
    }

    const status = request.query.status;
    if (status && !['pending', 'confirmed', 'rejected', 'expired'].includes(status)) {
      return reply.code(400).send({ error: 'Invalid appointment status filter' });
    }

    try {
      await expirePendingRequests(app.pg);
      const { rows } = await app.pg.query(
        `SELECT id, client_name AS name, client_email AS email, client_phone AS phone,
                service_id AS "serviceId", duration_minutes AS "durationMinutes",
                buffer_minutes AS "bufferMinutes",
                to_char(start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
                time_zone AS "timeZone", status, created_at AS "createdAt"
         FROM appointments
         WHERE ($1::text IS NULL OR status = $1)
         ORDER BY start_at ASC
         LIMIT 100`,
        [status || null]
      );
      return { appointmentRequests: rows };
    } catch (error) {
      app.log.error({ err: error }, 'Could not load appointment requests');
      return reply.code(503).send({ error: 'Appointment requests are temporarily unavailable' });
    }
  });

  app.patch('/api/v1/staff/appointment-requests/:id', {
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } }
      },
      body: {
        type: 'object',
        required: ['status'],
        additionalProperties: false,
        properties: { status: { type: 'string', enum: ['confirmed', 'rejected'] } }
      }
    }
  }, async (request, reply) => {
    if (!authorizeStaff(request, config.staffApiToken)) {
      return reply.code(config.staffApiToken ? 401 : 503)
        .send({ error: config.staffApiToken ? 'Staff authorization required' : 'Staff API is not configured' });
    }

    try {
      await expirePendingRequests(app.pg);
    } catch (error) {
      app.log.error({ err: error }, 'Could not expire pending appointment requests');
      return reply.code(503).send({ error: 'The appointment decision could not be saved' });
    }

    const client = await app.pg.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        'SELECT id, status FROM appointments WHERE id = $1::uuid FOR UPDATE',
        [request.params.id]
      );

      if (!existing.rows.length || existing.rows[0].status !== 'pending') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Only pending requests can be confirmed or rejected' });
      }

      const { rows } = await client.query(
        `UPDATE appointments SET status = $2, updated_at = now()
         WHERE id = $1::uuid AND status = 'pending'
         RETURNING id, status`,
        [request.params.id, request.body.status]
      );
      await client.query('COMMIT');
      return { appointmentRequest: rows[0] };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        app.log.error({ err: rollbackError }, 'Could not roll back appointment decision');
      }
      if (error.code === '23P01') {
        return reply.code(409).send({ error: 'This request conflicts with another active appointment' });
      }
      app.log.error({ err: error }, 'Could not update appointment request');
      return reply.code(503).send({ error: 'The appointment decision could not be saved' });
    } finally {
      client.release();
    }
  });

  return app;
}

export async function applyMigrations(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);

  const files = (await readdir(MIGRATIONS_DIRECTORY))
    .filter(file => file.endsWith('.sql'))
    .sort();

  for (const filename of files) {
    const { rows } = await pool.query(
      'SELECT 1 FROM schema_migrations WHERE filename = $1',
      [filename]
    );
    if (rows.length) continue;

    const sql = await readFile(new URL(filename, MIGRATIONS_DIRECTORY), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (client.exec) {
        await client.exec(sql);
      } else {
        await client.query(sql);
      }
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Migration rollback failed:', rollbackError.message);
      }
      throw new Error(`Failed applying database migration ${filename}: ${error.message}`, { cause: error });
    } finally {
      client.release();
    }
  }
}

export function generateSlots({
  date,
  durationMinutes,
  bufferMinutes = 0,
  availability,
  busy = [],
  now = getClinicDateTime()
}) {
  const todayMinutes = now.date === date ? timeToMinutes(now.time) : -1;
  const result = [];

  for (const window of availability) {
    const opens = timeToMinutes(window.opensAt);
    const closes = timeToMinutes(window.closesAt);
    const interval = Number(window.slotIntervalMinutes);
    if (!Number.isInteger(interval) || interval < 1) continue;

    for (let start = opens; start + durationMinutes + bufferMinutes <= closes; start += interval) {
      if (date === now.date && start <= todayMinutes) continue;
      const end = start + durationMinutes;
      const blockedUntil = end + bufferMinutes;
      const overlaps = busy.some(period =>
        start < timeToMinutes(period.endAt) && blockedUntil > timeToMinutes(period.startAt)
      );
      if (!overlaps) {
        result.push({
          time: minutesToTime(start),
          startAt: `${date}T${minutesToTime(start)}:00`,
          endAt: `${date}T${minutesToTime(end)}:00`,
          blockedUntil: `${date}T${minutesToTime(blockedUntil)}:00`
        });
      }
    }
  }

  return result;
}

async function getAvailableSlots(pool, date, durationMinutes, bufferMinutes) {
  await expirePendingRequests(pool);
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const windowsResult = await pool.query(
    `SELECT opens_at::text AS "opensAt", closes_at::text AS "closesAt",
            slot_interval_minutes AS "slotIntervalMinutes"
     FROM weekly_availability
     WHERE therapist_id = 1 AND weekday = $1 AND active = TRUE
     ORDER BY opens_at`,
    [weekday]
  );
  const busyResult = await pool.query(
    `SELECT to_char(start_at, 'HH24:MI:SS') AS "startAt",
            to_char(end_at, 'HH24:MI:SS') AS "endAt"
     FROM appointments
     WHERE therapist_id = 1
       AND status IN ('pending', 'confirmed')
       AND start_at < ($1::date + interval '1 day')
       AND end_at > $1::date`,
    [date]
  );

  return generateSlots({
    date,
    durationMinutes,
    bufferMinutes,
    availability: windowsResult.rows,
    busy: busyResult.rows
  });
}

async function getService(pool, serviceId) {
  const { rows } = await pool.query(
    `SELECT id, durations_minutes AS "durationsMinutes",
            buffer_minutes AS "bufferMinutes"
     FROM services WHERE id = $1 AND active = TRUE`,
    [serviceId]
  );
  return rows[0] || null;
}

async function expirePendingRequests(pool) {
  await pool.query(
    `UPDATE appointments SET status = 'expired', updated_at = now()
     WHERE status = 'pending' AND expires_at <= now()`
  );
}

function authorizeStaff(request, staffApiToken) {
  if (!staffApiToken) return false;
  const authorization = request.headers.authorization || '';
  const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const expectedHash = createHash('sha256').update(staffApiToken).digest();
  const suppliedHash = createHash('sha256').update(supplied).digest();
  return timingSafeEqual(expectedHash, suppliedHash);
}

function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function isValidTime(value) {
  return typeof value === 'string'
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function getClinicDateTime() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`
  };
}

function getClinicDate() {
  return getClinicDateTime().date;
}

function timeToMinutes(time) {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

function minutesToTime(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

async function start() {
  const config = loadConfig();
  let database;
  if (config.databaseMode === 'pglite') {
    const { createPGliteDatabase } = await import('./pglite-database.js');
    database = await createPGliteDatabase();
  }
  const app = await buildApp({ config, database });
  if (database) {
    app.addHook('onClose', () => database.end());
  }

  try {
    await app.ready();
    await applyMigrations(app.pg);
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
