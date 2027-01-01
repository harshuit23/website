import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import postgres from '@fastify/postgres';
import rateLimit from '@fastify/rate-limit';
import { createGoogleCalendarClient, decryptSecret, encryptSecret } from './google-calendar.js';
import { createClinicSecurity } from './clinic-security.js';
import { seedDevelopmentData } from './development-seed.js';
import { registerClinicRoutes, requirePatient } from './clinic-routes.js';
import { preflightPatientDocumentStorage } from './patient-document-storage.js';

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
  const smtpPort = Number(env.SMTP_PORT || 587);
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    throw new Error('SMTP_PORT must be an integer between 1 and 65535.');
  }

  const staffApiToken = env.STAFF_API_TOKEN || '';
  const testModeEnabled = env.TEST_MODE === 'true';
  const databaseMode = env.DATABASE_MODE || 'postgres';
  if (!['postgres', 'pglite'].includes(databaseMode)) {
    throw new Error('DATABASE_MODE must be either postgres or pglite.');
  }
  if (databaseMode === 'pglite' && env.NODE_ENV === 'production') {
    throw new Error('PGlite is for local development only; use PostgreSQL in production.');
  }
  const host = env.HOST || '0.0.0.0';
  const isLoopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(host);
  const localDevelopmentMode = databaseMode === 'pglite'
    && env.NODE_ENV !== 'production'
    && isLoopbackHost;
  if ((testModeEnabled || env.DEV_SEED_USERS === 'true') && !localDevelopmentMode) {
    throw new Error('TEST_MODE and DEV_SEED_USERS are allowed only with PGlite bound to localhost in development.');
  }
  if (staffApiToken && staffApiToken.length < 32) {
    throw new Error('STAFF_API_TOKEN must contain at least 32 characters.');
  }
  if (env.ENABLE_BOOKING_REQUESTS === 'true' && !staffApiToken) {
    throw new Error('STAFF_API_TOKEN must be configured before enabling booking requests.');
  }

  const googleClientId = env.GOOGLE_CLIENT_ID || '';
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET || '';
  const googleRedirectUri = env.GOOGLE_REDIRECT_URI || '';
  const googleConfigured = Boolean(googleClientId || googleClientSecret || googleRedirectUri);
  if (googleConfigured && !(googleClientId && googleClientSecret && googleRedirectUri)) {
    throw new Error('GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI must be configured together.');
  }
  let googleTokenEncryptionKey;
  if (googleConfigured) {
    try {
      googleTokenEncryptionKey = Buffer.from(env.GOOGLE_TOKEN_ENCRYPTION_KEY || '', 'base64');
    } catch {
      throw new Error('GOOGLE_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
    }
    if (googleTokenEncryptionKey.length !== 32) {
      throw new Error('GOOGLE_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
    }
    let redirect;
    try {
      redirect = new URL(googleRedirectUri);
    } catch {
      throw new Error('GOOGLE_REDIRECT_URI must be a valid HTTPS URL.');
    }
    if (redirect.protocol !== 'https:' && !(isLocalDevelopmentOrigin && redirect.hostname === 'localhost')) {
      throw new Error('GOOGLE_REDIRECT_URI must use HTTPS except for localhost during development.');
    }
  }

  const clinicalFeaturesEnabled = env.ENABLE_CLINICAL_FEATURES === 'true';
  let clinicalDataEncryptionKey;
  if (env.CLINICAL_DATA_ENCRYPTION_KEY) {
    try {
      clinicalDataEncryptionKey = Buffer.from(env.CLINICAL_DATA_ENCRYPTION_KEY, 'base64');
    } catch {
      throw new Error('CLINICAL_DATA_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
    }
    if (clinicalDataEncryptionKey.length !== 32) {
      throw new Error('CLINICAL_DATA_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
    }
  }
  if (clinicalFeaturesEnabled && !clinicalDataEncryptionKey) {
    throw new Error('CLINICAL_DATA_ENCRYPTION_KEY must be configured before enabling clinical features.');
  }
  if ((testModeEnabled || env.DEV_SEED_USERS === 'true')
    && (!clinicalFeaturesEnabled || !clinicalDataEncryptionKey)) {
    throw new Error('TEST_MODE requires ENABLE_CLINICAL_FEATURES and CLINICAL_DATA_ENCRYPTION_KEY.');
  }
  const smtpHost = env.SMTP_HOST || '';
  const smtpFrom = env.SMTP_FROM || '';
  if (Boolean(smtpHost) !== Boolean(smtpFrom)) {
    throw new Error('SMTP_HOST and SMTP_FROM must be configured together.');
  }
  if (Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASSWORD)) {
    throw new Error('SMTP_USER and SMTP_PASSWORD must be configured together.');
  }
  if (!smtpHost && (env.SMTP_USER || env.SMTP_PASSWORD)) {
    throw new Error('SMTP credentials require SMTP_HOST and SMTP_FROM.');
  }

  return {
    frontendOrigin,
    databaseUrl: env.DATABASE_URL || 'postgres://eringlen:eringlen@localhost:5432/eringlen',
    databaseMode,
    host,
    port,
    bookingEnabled: env.ENABLE_BOOKING_REQUESTS === 'true',
    staffApiToken,
    googleClientId,
    googleClientSecret,
    googleRedirectUri,
    googleTokenEncryptionKey,
    googleAppointmentCalendarId: env.GOOGLE_CALENDAR_ID || '',
    clinicalFeaturesEnabled,
    clinicalDataEncryptionKey,
    clinicalFilesPath: resolve(env.CLINICAL_FILES_PATH || 'clinical-files'),
    patientDocumentStorage: resolve(env.PATIENT_DOCUMENT_STORAGE || '/mnt/clinic'),
    localDevelopmentMode,
    testModeEnabled,
    seedDevelopmentUsers: testModeEnabled || env.DEV_SEED_USERS === 'true',
    isProduction,
    runMigrationsAtStartup: !isProduction,
    smtpHost,
    smtpPort,
    smtpSecure: env.SMTP_SECURE === 'true',
    smtpUser: env.SMTP_USER || '',
    smtpPassword: env.SMTP_PASSWORD || '',
    smtpFrom
  };
}

export async function buildApp({
  config = loadConfig(),
  database,
  googleCalendar = createGoogleCalendarClient(config),
  clinicSecurity = createClinicSecurity(config),
  logger = true
} = {}) {
  const app = Fastify({
    logger: logger ? {
      redact: { paths: ['req.url', 'err.query', 'err.params', 'err.detail'], censor: '[Redacted]' }
    } : false,
    bodyLimit: 65536,
    ajv: { customOptions: { removeAdditional: false } }
  });

  await app.register(multipart, {
    limits: {
      fileSize: 6 * 1024 * 1024,
      files: 1,
      fields: 20,
      fieldSize: 2 * 1024 * 1024
    }
  });
  await app.register(cors, {
    origin: config.frontendOrigin,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key']
  });
  await app.register(rateLimit, { global: false });

  if (database) {
    app.decorate('pg', database);
  } else if (config.databaseMode === 'pglite') {
    throw new Error('Pass an initialized embedded database when DATABASE_MODE=pglite.');
  } else {
    await app.register(postgres, { connectionString: config.databaseUrl });
  }
  app.decorate('googleCalendar', googleCalendar);
  app.decorate('clinicSecurity', clinicSecurity);

  if (config.isProduction && config.clinicalFeaturesEnabled) {
    await preflightPatientDocumentStorage(config.patientDocumentStorage, { requireMount: true });
  }

  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) return;

    reply.header('Cache-Control', 'no-store');
    if (request.url.startsWith('/api/v1/calendar/oauth/callback?')) return;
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
    services: [
      'Lymphatic Drainage Massage',
      'Swedish / Deep Tissue',
      'Hot Stone Therapy',
      'Cupping Therapy'
    ],
    example: {
      name: 'Alex Example',
      email: 'alex@example.invalid',
      appointmentDate: '2030-01-15T10:00:00-05:00'
    }
  }));

  await registerClinicRoutes(app, config, clinicSecurity);

  app.get('/api/v1/services', async (_request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT s.id, s.name, s.buffer_minutes AS "bufferMinutes",
                COALESCE(array_agg(r.duration_minutes ORDER BY r.duration_minutes)
                  FILTER (WHERE r.duration_minutes IS NOT NULL), ARRAY[]::integer[]) AS "durationsMinutes",
                COALESCE(jsonb_agg(jsonb_build_object(
                  'durationMinutes', r.duration_minutes,
                  'priceCents', r.price_cents,
                  'currency', r.currency
                ) ORDER BY r.duration_minutes) FILTER (WHERE r.duration_minutes IS NOT NULL), '[]'::jsonb) AS rates
         FROM services s
         LEFT JOIN service_rates r ON r.service_id = s.id AND r.active
         WHERE s.active = TRUE
         GROUP BY s.id
         ORDER BY s.name`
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

  app.get('/api/v1/staff/calendar/connect', async (request, reply) => {
    if (!(await authorizeStaff(request, config.staffApiToken, app.pg))) {
      return reply.code(config.staffApiToken ? 401 : 503)
        .send({ error: config.staffApiToken ? 'Staff authorization required' : 'Staff API is not configured' });
    }
    if (!app.googleCalendar.configured() || !config.googleTokenEncryptionKey) {
      return reply.code(503).send({ error: 'Google Calendar integration is not configured' });
    }

    try {
      const state = randomBytes(32).toString('base64url');
      const stateHash = createHash('sha256').update(state).digest('hex');
      await app.pg.query('DELETE FROM google_calendar_oauth_states WHERE expires_at <= now()');
      await app.pg.query(
        `INSERT INTO google_calendar_oauth_states (state_hash, expires_at, user_id)
         VALUES ($1, now() + interval '10 minutes', $2)`,
        [stateHash, request.clinicUser?.id || null]
      );
      return { authorizationUrl: app.googleCalendar.authorizationUrl(state) };
    } catch (error) {
      app.log.error({ err: error }, 'Could not begin Google Calendar authorization');
      return reply.code(503).send({ error: 'Google Calendar authorization is temporarily unavailable' });
    }
  });

  app.get('/api/v1/calendar/oauth/callback', {
    schema: {
      querystring: {
        type: 'object',
        required: ['state'],
        properties: {
          state: { type: 'string', minLength: 32, maxLength: 128 },
          code: { type: 'string', minLength: 1, maxLength: 2048 },
          error: { type: 'string', maxLength: 128 }
        }
      }
    }
  }, async (request, reply) => {
    if (request.query.error || !request.query.code) {
      return reply.code(400).send({ error: 'Google Calendar authorization was not completed' });
    }
    if (!app.googleCalendar.configured() || !config.googleTokenEncryptionKey) {
      return reply.code(503).send({ error: 'Google Calendar integration is not configured' });
    }

    try {
      const stateHash = createHash('sha256').update(request.query.state).digest('hex');
      const state = await app.pg.query(
        `DELETE FROM google_calendar_oauth_states
         WHERE state_hash = $1 AND expires_at > now()
         RETURNING user_id`,
        [stateHash]
      );
      if (!state.rows.length) {
        return reply.code(400).send({ error: 'Google Calendar authorization state is invalid or expired' });
      }

      const token = await app.googleCalendar.exchangeCode(request.query.code);
      if (!token.refresh_token) {
        return reply.code(502).send({ error: 'Google did not provide a refresh token; reconnect and grant access' });
      }
      await app.pg.query(
        `INSERT INTO google_calendar_connection (id, refresh_token_encrypted, appointment_calendar_id, owner_user_id)
         VALUES (true, $1, NULLIF($2, ''), $3)
         ON CONFLICT (id) DO UPDATE SET
           refresh_token_encrypted = EXCLUDED.refresh_token_encrypted,
           owner_user_id = COALESCE(EXCLUDED.owner_user_id, google_calendar_connection.owner_user_id),
           appointment_calendar_id = COALESCE(
             google_calendar_connection.appointment_calendar_id,
             EXCLUDED.appointment_calendar_id
           ),
           updated_at = now()`,
        [
          encryptSecret(token.refresh_token, config.googleTokenEncryptionKey),
          config.googleAppointmentCalendarId,
          state.rows[0].user_id
        ]
      );
      return { connected: true, message: 'Google Calendar is connected. Select calendars in the RMT dashboard.' };
    } catch (error) {
      app.log.error({ err: error }, 'Google Calendar authorization callback failed');
      return reply.code(503).send({ error: 'Google Calendar could not be connected' });
    }
  });

  app.get('/api/v1/staff/calendar', async (request, reply) => {
    if (!(await authorizeStaff(request, config.staffApiToken, app.pg))) {
      return reply.code(config.staffApiToken ? 401 : 503)
        .send({ error: config.staffApiToken ? 'Staff authorization required' : 'Staff API is not configured' });
    }

    try {
      const connection = await getCalendarConnection(app.pg);
      if (!connection) return { connected: false, calendars: [], selectedCalendarIds: [], appointmentCalendarId: null };
      if (request.clinicUser?.id && connection.owner_user_id
        && request.clinicUser.id !== connection.owner_user_id) {
        return reply.code(403).send({ error: 'This calendar connection belongs to another therapist' });
      }
      const accessToken = await getCalendarAccessToken(
        app.pg, app.googleCalendar, config.googleTokenEncryptionKey, connection
      );
      const { items = [] } = await app.googleCalendar.listCalendars(accessToken);
      await auditStaffAccess(app.pg, request, 'therapist.calendar.read', 'calendar', null);
      return {
        connected: true,
        calendars: items.map(({ id, summary, primary, accessRole }) => ({ id, summary, primary: Boolean(primary), accessRole })),
        selectedCalendarIds: connection.selected_calendar_ids,
        appointmentCalendarId: connection.appointment_calendar_id
      };
    } catch (error) {
      app.log.error({ err: error }, 'Could not load Google Calendars');
      return reply.code(503).send({ error: 'Google Calendars are temporarily unavailable' });
    }
  });

  app.put('/api/v1/staff/calendar', {
    schema: {
      body: {
        type: 'object',
        required: ['selectedCalendarIds', 'appointmentCalendarId'],
        additionalProperties: false,
        properties: {
          selectedCalendarIds: {
            type: 'array',
            maxItems: 100,
            uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: 256 }
          },
          appointmentCalendarId: { type: 'string', minLength: 1, maxLength: 256 }
        }
      }
    }
  }, async (request, reply) => {
    if (!(await authorizeStaff(request, config.staffApiToken, app.pg))) {
      return reply.code(config.staffApiToken ? 401 : 503)
        .send({ error: config.staffApiToken ? 'Staff authorization required' : 'Staff API is not configured' });
    }

    try {
      const connection = await getCalendarConnection(app.pg);
      if (!connection) return reply.code(409).send({ error: 'Connect Google Calendar before selecting calendars' });
      if (request.clinicUser?.id && connection.owner_user_id
        && request.clinicUser.id !== connection.owner_user_id) {
        return reply.code(403).send({ error: 'This calendar connection belongs to another therapist' });
      }
      const accessToken = await getCalendarAccessToken(
        app.pg, app.googleCalendar, config.googleTokenEncryptionKey, connection
      );
      const { items = [] } = await app.googleCalendar.listCalendars(accessToken);
      const byId = new Map(items.map(item => [item.id, item]));
      const selected = request.body.selectedCalendarIds;
      const appointmentCalendar = byId.get(request.body.appointmentCalendarId);
      if (
        selected.some(id => !byId.has(id))
        || !appointmentCalendar
        || !['owner', 'writer'].includes(appointmentCalendar.accessRole)
      ) {
        return reply.code(400).send({ error: 'Choose accessible calendars and a writable appointment calendar' });
      }

      await app.pg.query(
        `UPDATE google_calendar_connection
         SET selected_calendar_ids = $1, appointment_calendar_id = $2, updated_at = now()
         WHERE id = true`,
        [selected, request.body.appointmentCalendarId]
      );
      await auditStaffAccess(app.pg, request, 'therapist.calendar.update', 'calendar', null);
      return { selectedCalendarIds: selected, appointmentCalendarId: request.body.appointmentCalendarId };
    } catch (error) {
      app.log.error({ err: error }, 'Could not save Google Calendar selection');
      return reply.code(503).send({ error: 'Google Calendar settings could not be saved' });
    }
  });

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
        app.pg, date, request.query.durationMinutes, service.bufferMinutes,
        app.googleCalendar, config.googleTokenEncryptionKey
      );
      return { date, timeZone: TIME_ZONE, bufferMinutes: service.bufferMinutes, slots };
    } catch (error) {
      app.log.error({ err: error }, 'Could not calculate appointment availability');
      return reply.code(503).send({ error: 'Availability is temporarily unavailable' });
    }
  });

  const createAppointmentRequest = async (request, reply, identity) => {
    if (!config.bookingEnabled) {
      return reply.code(503).send({ error: 'Online appointment requests are not enabled' });
    }

    const { date, time, serviceId, durationMinutes } = request.body;
    if (!isValidDate(date) || date < getClinicDate() || !isValidTime(time)) {
      return reply.code(400).send({ error: 'Choose a valid future date and time' });
    }
    const clientName = identity.name.trim();
    const clientEmail = identity.email.trim().toLowerCase();
    const clientPhone = identity.phone.trim();
    const phoneDigits = clientPhone.match(/\d/g) || [];
    if (clientName.length < 2 || phoneDigits.length < 7) {
      return reply.code(400).send({ error: 'Update your account with a valid name and phone number before booking' });
    }

    try {
      await expirePendingRequests(app.pg);
      const service = await getService(app.pg, serviceId);
      if (!service || !service.durationsMinutes.includes(durationMinutes)) {
        return reply.code(400).send({ error: 'The selected service or session duration is invalid' });
      }

      const slots = await getAvailableSlots(
        app.pg, date, durationMinutes, service.bufferMinutes,
        app.googleCalendar, config.googleTokenEncryptionKey
      );
      if (!slots.some(slot => slot.time === time)) {
        return reply.code(409).send({ error: 'That appointment time is no longer available' });
      }

      const id = randomUUID();
      const { rows } = await app.pg.query(
        `INSERT INTO appointments
          (id, therapist_id, client_name, client_email, client_phone, service_id,
            duration_minutes, buffer_minutes, start_at, end_at, time_zone, status, expires_at,
            patient_user_id)
          VALUES
           ($1::uuid, 1, $2, $3, $4, $5, $6::integer, $9::integer,
            $7::date + $8::time,
            $7::date + $8::time + (($6::integer + $9::integer) * interval '1 minute'),
            $10, 'pending', now() + interval '24 hours',
            COALESCE($11::uuid, (
              SELECT id FROM clinic_users
              WHERE email = $3 AND role = 'patient'
                AND email_verified_at IS NOT NULL AND active = true
            )))
          RETURNING id, status`,
        [id, clientName, clientEmail, clientPhone, serviceId,
          durationMinutes, date, time, service.bufferMinutes, TIME_ZONE, identity.userId || null]
      );

      const notificationStatus = await notifyTherapists(app, 'A new appointment request is waiting for review.');
      return reply.code(201).send({
        requestId: rows[0].id,
        status: rows[0].status,
        message: 'Your request is pending therapist approval.',
        notificationStatus
      });
    } catch (error) {
      if (error.code === '23P01') {
        return reply.code(409).send({ error: 'That appointment time was just requested by someone else' });
      }
      app.log.error({ err: error }, 'Could not create appointment request');
      return reply.code(503).send({ error: 'We could not submit the request. Please try again later.' });
    }
  };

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
  }, async (request, reply) => createAppointmentRequest(request, reply, request.body));

  app.post('/api/v1/patient/appointment-requests', {
    preHandler: requirePatient(app, config),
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
        required: ['date', 'time', 'serviceId', 'durationMinutes'],
        additionalProperties: false,
        properties: {
          date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' },
          serviceId: { type: 'string', minLength: 1, maxLength: 80 },
          durationMinutes: { type: 'integer', minimum: 15, maximum: 240 }
        }
      }
    }
  }, async (request, reply) => createAppointmentRequest(request, reply, {
    name: request.clinicUser.displayName,
    email: request.clinicUser.email,
    phone: request.clinicUser.phone || '',
    userId: request.clinicUser.id
  }));

  app.get('/api/v1/staff/appointment-requests', async (request, reply) => {
    if (!(await authorizeStaff(request, config.staffApiToken, app.pg))) {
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
      await auditStaffAccess(app.pg, request, 'therapist.appointment_requests.read', 'appointment', null);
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
    if (!(await authorizeStaff(request, config.staffApiToken, app.pg))) {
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
    let createdEvent;
    let accessToken;
    let appointmentCalendarId;
    let patientEmail;
    try {
      await client.query('BEGIN');
      if (request.body.status === 'confirmed') {
        await client.query('SELECT pg_advisory_xact_lock(74201, 1)');
      }
      const existing = await client.query(
        `SELECT id, status, to_char(start_at, 'YYYY-MM-DD') AS "startDate",
                to_char(start_at, 'HH24:MI') AS "startTime",
                to_char(end_at, 'YYYY-MM-DD') AS "endDate",
                to_char(end_at, 'HH24:MI') AS "endTime"
         FROM appointments WHERE id = $1::uuid FOR UPDATE`,
        [request.params.id]
      );

      if (!existing.rows.length || existing.rows[0].status !== 'pending') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Only pending requests can be confirmed or rejected' });
      }

      const appointment = existing.rows[0];
      if (request.body.status === 'confirmed') {
        const connection = await getCalendarConnection(client);
        if (connection) {
          appointmentCalendarId = connection.appointment_calendar_id;
          if (!appointmentCalendarId) {
            await client.query('ROLLBACK');
            return reply.code(503).send({ error: 'Select a dedicated appointment calendar before confirming bookings' });
          }

          accessToken = await getCalendarAccessToken(
            client, app.googleCalendar, config.googleTokenEncryptionKey, connection
          );
          const startAt = clinicDateTimeToIso(appointment.startDate, appointment.startTime);
          const endAt = clinicDateTimeToIso(appointment.endDate, appointment.endTime);
          const freeBusyStart = clinicDateTimeToIso(appointment.startDate, '00:00');
          const freeBusyEnd = clinicDateTimeToIso(addDays(appointment.endDate, 1), '00:00');
          const periods = await app.googleCalendar.getBusyPeriods(
            accessToken, connection.selected_calendar_ids, freeBusyStart, freeBusyEnd
          );
          if (periods.some(period =>
            Date.parse(period.start) < Date.parse(endAt)
            && Date.parse(period.end) > Date.parse(startAt)
          )) {
            await client.query('ROLLBACK');
            return reply.code(409).send({ error: 'This appointment now conflicts with an external calendar event' });
          }
          try {
            createdEvent = await app.googleCalendar.createAppointmentEvent(
              accessToken,
              appointmentCalendarId,
              { id: appointment.id, startAt, endAt }
            );
          } catch (error) {
            if (error.statusCode !== 409) throw error;
            createdEvent = await app.googleCalendar.getAppointmentEvent(
              accessToken, appointmentCalendarId, appointment.id
            );
            if (createdEvent.extendedProperties?.private?.appointmentId !== appointment.id) {
              throw new Error('An existing Google event does not match the appointment');
            }
          }
          if (!createdEvent.id) throw new Error('Google Calendar did not return an event ID');
        }
      }

      const { rows } = await client.query(
        `UPDATE appointments
         SET status = $2, calendar_id = $3, calendar_event_id = $4, updated_at = now()
         WHERE id = $1::uuid AND status = 'pending'
         RETURNING id, status`,
        [
          request.params.id,
          request.body.status,
          createdEvent ? appointmentCalendarId : null,
          createdEvent?.id || null
        ]
      );
      const patient = await client.query(
        'SELECT client_email FROM appointments WHERE id = $1::uuid',
        [request.params.id]
      );
      patientEmail = patient.rows[0]?.client_email;
      if (request.clinicUser?.id) {
        await auditStaffAccess(client, request, `therapist.appointment.${request.body.status}`, 'appointment', request.params.id);
      }
      await client.query('COMMIT');
      const notificationStatus = await notifyOne(
        app, patientEmail,
        request.body.status === 'confirmed'
          ? 'Your ErinGlen Wellness appointment request has been updated. Sign in to your patient portal for details.'
          : 'Your ErinGlen Wellness appointment request has been updated. Please contact the clinic if you have questions.'
      );
      return { appointmentRequest: rows[0], notificationStatus };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        app.log.error({ err: rollbackError }, 'Could not roll back appointment decision');
      }
      if (createdEvent?.id && appointmentCalendarId && accessToken) {
        try {
          await app.googleCalendar.deleteEvent(accessToken, appointmentCalendarId, createdEvent.id);
        } catch (cleanupError) {
          app.log.error({ err: cleanupError }, 'Could not remove uncommitted Google Calendar event');
        }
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

async function getAvailableSlots(pool, date, durationMinutes, bufferMinutes, calendar, tokenKey) {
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
  const externalBusy = await getExternalBusyForDate(pool, calendar, tokenKey, date);

  return generateSlots({
    date,
    durationMinutes,
    bufferMinutes,
    availability: windowsResult.rows,
    busy: [...busyResult.rows, ...externalBusy]
  });
}

async function getCalendarConnection(pool) {
  const { rows } = await pool.query(
    `SELECT refresh_token_encrypted, selected_calendar_ids, appointment_calendar_id
     FROM google_calendar_connection WHERE id = true`
  );
  return rows[0] || null;
}

async function getCalendarAccessToken(pool, calendar, tokenKey, connection) {
  if (!calendar.configured() || !tokenKey) {
    throw new Error('Google Calendar integration is not configured');
  }
  const refreshToken = decryptSecret(connection.refresh_token_encrypted, tokenKey);
  return calendar.refreshAccessToken(refreshToken);
}

async function getExternalBusyForDate(pool, calendar, tokenKey, date) {
  const connection = await getCalendarConnection(pool);
  if (!connection || connection.selected_calendar_ids.length === 0) return [];
  const accessToken = await getCalendarAccessToken(pool, calendar, tokenKey, connection);
  const start = clinicDateTimeToIso(date, '00:00');
  const end = clinicDateTimeToIso(addDays(date, 1), '00:00');
  const periods = await calendar.getBusyPeriods(
    accessToken, connection.selected_calendar_ids, start, end
  );

  return periods.map(period => ({
    startAt: clinicTimeForDate(period.start, date),
    endAt: clinicTimeForDate(period.end, date)
  }));
}

async function getService(pool, serviceId) {
  const { rows } = await pool.query(
    `SELECT s.id, s.buffer_minutes AS "bufferMinutes",
            COALESCE(array_agg(r.duration_minutes ORDER BY r.duration_minutes)
              FILTER (WHERE r.duration_minutes IS NOT NULL), ARRAY[]::integer[]) AS "durationsMinutes",
            COALESCE(jsonb_agg(jsonb_build_object(
              'durationMinutes', r.duration_minutes,
              'priceCents', r.price_cents,
              'currency', r.currency
            ) ORDER BY r.duration_minutes) FILTER (WHERE r.duration_minutes IS NOT NULL), '[]'::jsonb) AS rates
     FROM services s
     LEFT JOIN service_rates r ON r.service_id = s.id AND r.active
     WHERE s.id = $1 AND s.active = TRUE
     GROUP BY s.id`,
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

async function notifyTherapists(app, text) {
  if (!app.clinicSecurity.isMailConfigured()) return 'not_configured';
  try {
    const { rows } = await app.pg.query(
      `SELECT email FROM clinic_users
       WHERE role IN ('therapist', 'admin') AND active = true AND email_verified_at IS NOT NULL`
    );
    if (!rows.length) return 'no_recipients';
    const results = await Promise.all(rows.map(({ email }) =>
      notifyOne(app, email, text)
    ));
    return results.every(status => status === 'sent') ? 'sent' : 'failed';
  } catch (error) {
    app.log.error({ err: error }, 'Therapist notification could not be delivered');
    return 'failed';
  }
}

async function notifyOne(app, email, text) {
  if (!email) return 'no_recipient';
  if (!app.clinicSecurity.isMailConfigured()) return 'not_configured';
  try {
    await app.clinicSecurity.sendMail({
      to: email,
      subject: 'ErinGlen Wellness appointment update',
      text
    });
    return 'sent';
  } catch (error) {
    app.log.error({ err: error }, 'Clinic notification could not be delivered');
    return 'failed';
  }
}

async function auditStaffAccess(database, request, action, resourceType, resourceId) {
  if (!request.clinicUser?.id) return;
  await database.query(
    `INSERT INTO clinic_audit_log (actor_user_id, action, resource_type, resource_id)
     VALUES ($1, $2, $3, $4)`,
    [request.clinicUser.id, action, resourceType, resourceId]
  );
}

async function authorizeStaff(request, staffApiToken, database) {
  const authorization = request.headers.authorization || '';
  const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (staffApiToken && supplied) {
    const expectedHash = createHash('sha256').update(staffApiToken).digest();
    const suppliedHash = createHash('sha256').update(supplied).digest();
    if (timingSafeEqual(expectedHash, suppliedHash)) return true;
  }
  const cookies = Object.fromEntries((request.headers.cookie || '').split(';').map(part => {
    const [name, ...value] = part.trim().split('=');
    return [name, value.join('=')];
  }));
  const session = cookies.eringlen_session;
  if (!session) return false;
  const { rows } = await database.query(
    `SELECT u.id, u.role FROM clinic_sessions s JOIN clinic_users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active = true
       AND u.role IN ('therapist', 'admin')`,
    [createHash('sha256').update(session).digest('hex')]
  );
  if (rows.length) {
    request.clinicUser = rows[0];
  }
  return rows.length > 0;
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

function clinicDateTimeToIso(date, time) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(localAsUtc));
  const values = Object.fromEntries(parts.map(part => [part.type, Number(part.value)]));
  const representedAsUtc = Date.UTC(
    values.year, values.month - 1, values.day, values.hour, values.minute, values.second
  );
  return new Date(localAsUtc - (representedAsUtc - localAsUtc)).toISOString();
}

function clinicTimeForDate(instant, date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(instant));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const localDate = `${values.year}-${values.month}-${values.day}`;
  if (localDate < date) return '00:00:00';
  if (localDate > date) return '23:59:59';
  return `${values.hour}:${values.minute}:${values.second}`;
}

function addDays(date, days) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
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
    await runStartupDatabaseTasks(app, config);
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    app.log.error(error);
    await app.close();
    process.exitCode = 1;
  }
}

export async function runStartupDatabaseTasks(app, config) {
  if (config.runMigrationsAtStartup) {
    await applyMigrations(app.pg);
  } else {
    app.log.info('Production startup skips all SQL migrations; apply them separately before deploying schema changes.');
  }
  if (config.seedDevelopmentUsers) {
    await seedDevelopmentData(app.pg, app.clinicSecurity);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await start();
}
