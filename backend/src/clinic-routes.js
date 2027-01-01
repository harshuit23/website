import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { hashToken, newToken } from './clinic-security.js';

const SESSION_COOKIE = 'eringlen_session';
const SESSION_DAYS = 7;
const uuidParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } }
};
const textArray = {
  type: 'array',
  maxItems: 50,
  items: { type: 'string', maxLength: 1000 }
};

export function requirePatient(app, config) {
  return requireRole(app, ['patient'], config);
}

export async function registerClinicRoutes(app, config, security) {
  app.decorateRequest('clinicUser', null);

  app.post('/api/v1/auth/register', {
    config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    schema: {
      body: {
        type: 'object',
        required: ['name', 'email', 'phone'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 2, maxLength: 120 },
          email: { type: 'string', format: 'email', maxLength: 254 },
          phone: { type: 'string', minLength: 7, maxLength: 30, pattern: '^[+()0-9 .-]+$' }
        }
      }
    }
  }, async (request, reply) => {
    if (!security.isMailConfigured()) {
      return reply.code(503).send({ error: 'Email delivery is not configured' });
    }
    const name = request.body.name.trim();
    const email = request.body.email.trim().toLowerCase();
    const phone = request.body.phone.trim();
    if (name.length < 2 || (phone.match(/\d/g) || []).length < 7) {
      return reply.code(400).send({ error: 'Enter a valid name and phone number' });
    }

    let delivery;
    try {
      let userId;
      let loginToken;
      const client = await app.pg.connect();
      try {
        await client.query('BEGIN');
        const inserted = await client.query(
          `INSERT INTO clinic_users (id, email, display_name, phone, role)
           VALUES ($1, $2, $3, $4, 'patient')
           ON CONFLICT (email) DO UPDATE SET updated_at = now()
           RETURNING id, role, active`,
          [randomUUID(), email, name, phone]
        );
        if (inserted.rows[0].role === 'patient' && inserted.rows[0].active) {
          userId = inserted.rows[0].id;
          loginToken = await createLoginToken(client, userId);
        }
        await client.query('COMMIT');
      } catch (error) {
        await rollback(client, request.log);
        throw error;
      } finally {
        client.release();
      }
      if (userId && loginToken) {
        delivery = await sendLoginLink(security, config, email, loginToken, 'portal.html', request.log);
      }
      return reply.code(202).send({
        message: 'If this address can be registered, a sign-in link will be sent.',
        delivery: userId ? delivery : 'not_applicable'
      });
    } catch (error) {
      request.log.error({ err: error }, 'Patient registration could not be completed');
      return reply.code(503).send({ error: 'Registration is temporarily unavailable' });
    }
  });

  app.post('/api/v1/auth/login', {
    config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    schema: {
      body: {
        type: 'object',
        required: ['email'],
        additionalProperties: false,
        properties: { email: { type: 'string', format: 'email', maxLength: 254 } }
      }
    }
  }, async (request, reply) => {
    if (!security.isMailConfigured()) {
      return reply.code(503).send({ error: 'Email delivery is not configured' });
    }
    const email = request.body.email.trim().toLowerCase();
    try {
      const { rows } = await app.pg.query(
        'SELECT id, active, role FROM clinic_users WHERE email = $1',
        [email]
      );
      if (rows[0]?.active) {
        const token = await createLoginToken(app.pg, rows[0].id);
        const page = ['therapist', 'admin'].includes(rows[0].role) ? 'therapist.html' : 'portal.html';
        await sendLoginLink(security, config, email, token, page, request.log);
      }
      return reply.code(202).send({
        message: 'If an active account exists for this address, a sign-in link will be sent.'
      });
    } catch (error) {
      request.log.error({ err: error }, 'Sign-in link could not be sent');
      return reply.code(503).send({ error: 'Sign-in is temporarily unavailable' });
    }
  });

  app.post('/api/v1/auth/verify', {
    schema: {
      body: {
        type: 'object',
        required: ['token'],
        additionalProperties: false,
        properties: { token: { type: 'string', minLength: 40, maxLength: 128 } }
      }
    }
  }, async (request, reply) => {
    const tokenHash = hashToken(request.body.token);
    const client = await app.pg.connect();
    try {
      await client.query('BEGIN');
      const claimed = await client.query(
        `DELETE FROM clinic_login_tokens
         WHERE token_hash = $1 AND expires_at > now()
         RETURNING user_id`,
        [tokenHash]
      );
      if (!claimed.rows.length) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'This sign-in link is invalid or expired' });
      }
      const user = await client.query(
        `UPDATE clinic_users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now()
         WHERE id = $1 AND active = true
         RETURNING id`,
        [claimed.rows[0].user_id]
      );
      if (!user.rows.length) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'This sign-in link is invalid or expired' });
      }
      await client.query(
        `UPDATE appointments SET patient_user_id = $1
         WHERE patient_user_id IS NULL AND client_email = (
           SELECT email FROM clinic_users WHERE id = $1 AND role = 'patient'
         )`,
        [user.rows[0].id]
      );
      const sessionToken = newToken();
      await client.query(
        `INSERT INTO clinic_sessions (token_hash, user_id, expires_at)
         VALUES ($1, $2, now() + interval '7 days')`,
        [hashToken(sessionToken), user.rows[0].id]
      );
      await audit(client, user.rows[0].id, 'auth.login', 'session', null);
      const signedInUser = await loadUser(client, user.rows[0].id);
      await client.query('COMMIT');
      reply.header('Set-Cookie', sessionCookie(sessionToken, config));
      return { user: signedInUser };
    } catch (error) {
      await rollback(client, request.log);
      request.log.error({ err: error }, 'Sign-in link verification failed');
      return reply.code(503).send({ error: 'Sign-in could not be completed' });
    } finally {
      client.release();
    }
  });

  app.get('/api/v1/auth/me', { preHandler: requireUser(app, config) }, async request => ({
    user: safeUser(request.clinicUser)
  }));

  app.post('/api/v1/auth/logout', { preHandler: requireUser(app, config) }, async (request, reply) => {
    await app.pg.query('DELETE FROM clinic_sessions WHERE token_hash = $1', [request.clinicSessionHash]);
    await app.pg.query(
      'INSERT INTO clinic_audit_log (actor_user_id, action, resource_type) VALUES ($1, $2, $3)',
      [request.clinicUser.id, 'auth.logout', 'session']
    );
    reply.header('Set-Cookie', clearSessionCookie(config));
    return { signedOut: true };
  });

  app.get('/api/v1/patient/appointments', {
    preHandler: requireRole(app, ['patient'], config)
  }, async (request, reply) => {
    try {
      await audit(app.pg, request.clinicUser.id, 'patient.appointments.read', 'appointment', null);
      const { rows } = await app.pg.query(
        `SELECT a.id, a.status, s.name AS service,
                a.duration_minutes AS "durationMinutes",
                to_char(a.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
                a.time_zone AS "timeZone",
                EXISTS (SELECT 1 FROM patient_intake_records i WHERE i.appointment_id = a.id) AS "intakeComplete",
                EXISTS (SELECT 1 FROM patient_intake_records i
                  WHERE i.appointment_id = a.id AND i.pdf_storage_key IS NOT NULL) AS "intakePdfAvailable",
                EXISTS (SELECT 1 FROM treatment_consents c WHERE c.appointment_id = a.id) AS "consentComplete"
         FROM appointments a JOIN services s ON s.id = a.service_id
         WHERE a.patient_user_id = $1
         ORDER BY a.start_at DESC LIMIT 100`,
        [request.clinicUser.id]
      );
      return { appointments: rows };
    } catch (error) {
      request.log.error({ err: error }, 'Patient appointment list could not be loaded');
      return reply.code(503).send({ error: 'Appointments are temporarily unavailable' });
    }
  });

  app.get('/api/v1/patient/appointments/:id/intake', {
    preHandler: requireRole(app, ['patient'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT id, form_version AS "formVersion",
                payload_schema_version AS "schemaVersion", submitted_at AS "submittedAt",
                encrypted_payload AS payload, pdf_storage_key AS "pdfStorageKey"
         FROM patient_intake_records
         WHERE appointment_id = $1 AND patient_user_id = $2
         ORDER BY form_version DESC LIMIT 1`,
        [request.params.id, request.clinicUser.id]
      );
      if (!rows.length) return reply.code(404).send({ error: 'Health intake not found' });
      await audit(app.pg, request.clinicUser.id, 'patient.intake.read', 'intake', rows[0].id);
      return {
        intake: {
          id: rows[0].id,
          formVersion: rows[0].formVersion,
          schemaVersion: rows[0].schemaVersion,
          submittedAt: rows[0].submittedAt,
          pdfAvailable: Boolean(rows[0].pdfStorageKey),
          ...security.decrypt(rows[0].payload)
        }
      };
    } catch (error) {
      request.log.error({ err: error }, 'Patient health intake could not be loaded');
      return reply.code(503).send({ error: 'Health intake is temporarily unavailable' });
    }
  });

  app.post('/api/v1/patient/appointments/:id/health-intake', {
    preHandler: requireRole(app, ['patient'], config),
    bodyLimit: 12 * 1024 * 1024,
    schema: { params: uuidParams }
  }, async (request, reply) => {
    let submittedAnswers;
    let pdf;

    if (request.isMultipart()) {
      const answersParts = [];
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          if (part.fieldname !== 'pdf' || part.mimetype !== 'application/pdf') {
            return reply.code(400).send({ error: 'Only one application/pdf file is accepted' });
          }
          pdf = await part.toBuffer();
        } else if (part.fieldname === 'answers') {
          answersParts.push(typeof part.value === 'string'
            ? part.value
            : (await part.toBuffer()).toString('utf8'));
        }
      }
      if (answersParts.length !== 1) {
        return reply.code(400).send({ error: 'Submit one JSON answers field' });
      }
      try {
        submittedAnswers = JSON.parse(answersParts[0]);
      } catch {
        return reply.code(400).send({ error: 'The answers field must contain valid JSON' });
      }
    } else {
      submittedAnswers = request.body?.answers;
      if (typeof request.body?.pdfBase64 === 'string') {
        pdf = Buffer.from(request.body.pdfBase64, 'base64');
      }
    }

    if (!submittedAnswers || typeof submittedAnswers !== 'object' || Array.isArray(submittedAnswers)) {
      return reply.code(400).send({ error: 'Structured intake answers are required' });
    }
    if (Object.keys(submittedAnswers).length > 250) {
      return reply.code(400).send({ error: 'Too many intake fields were submitted' });
    }
    if (typeof submittedAnswers.signature !== 'string'
      || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(submittedAnswers.signature)) {
      return reply.code(400).send({ error: 'Sign the health intake before submitting it' });
    }
    if (!submittedAnswers.fullName?.trim()
      || submittedAnswers.fullName.trim() !== request.clinicUser.displayName
      || submittedAnswers.email?.trim().toLowerCase() !== request.clinicUser.email.toLowerCase()) {
      return reply.code(400).send({ error: 'The intake name and email must match your patient account' });
    }
    if (!pdf || pdf.length < 16 || pdf.length > 6 * 1024 * 1024
      || !pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      return reply.code(400).send({ error: 'The generated PDF is invalid or exceeds the 6 MB limit' });
    }

    const idempotencyHeader = request.headers['idempotency-key'];
    if (idempotencyHeader && !/^[-A-Za-z0-9]{16,128}$/.test(String(idempotencyHeader))) {
      return reply.code(400).send({ error: 'Idempotency-Key must contain 16 to 128 letters, numbers, or hyphens' });
    }

    const keyHash = idempotencyHeader
      ? createHash('sha256').update(`${request.clinicUser.id}:${request.params.id}:${idempotencyHeader}`).digest('hex')
      : null;

    if (keyHash) {
      const replay = await app.pg.query(
        `SELECT intake_id AS "intakeId", status, response_body AS "responseBody"
         FROM patient_intake_idempotency_keys
         WHERE key_hash = $1 AND patient_user_id = $2 AND appointment_id = $3
           AND expires_at > now()`,
        [keyHash, request.clinicUser.id, request.params.id]
      );
      if (replay.rows.length) {
        return reply.code(replay.rows[0].status).send(replay.rows[0].responseBody);
      }
    }

    const client = await app.pg.connect();
    let filePath;
    let transactionStarted = false;
    let clientReleased = false;
    try {
      await client.query('BEGIN');
      transactionStarted = true;
      const appointment = await client.query(
        `SELECT id, status FROM appointments
         WHERE id = $1 AND patient_user_id = $2 FOR UPDATE`,
        [request.params.id, request.clinicUser.id]
      );
      if (!appointment.rows.length || !['pending', 'confirmed', 'completed'].includes(appointment.rows[0].status)) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return reply.code(404).send({ error: 'An eligible appointment was not found' });
      }

      const latest = await client.query(
        `SELECT id, form_version AS "formVersion" FROM patient_intake_records
         WHERE appointment_id = $1 ORDER BY form_version DESC LIMIT 1`,
        [request.params.id]
      );
      const formVersion = (latest.rows[0]?.formVersion || 0) + 1;
      const intakeId = randomUUID();
      const storageKey = `patients/${request.clinicUser.id}/intake/${intakeId}.pdf.enc`;
      const storageRoot = config.patientDocumentStorage || config.clinicalFilesPath;
      const { mkdir: mkdirDirectory } = await import('node:fs/promises');
      const { patientDocumentPath } = await import('./patient-document-storage.js');
      const documentPath = patientDocumentPath(storageRoot, request.clinicUser.id, intakeId);
      await mkdirDirectory(documentPath.intakeDirectory, { recursive: true, mode: 0o700 });
      filePath = documentPath.filePath;
      await writeFile(filePath, security.encryptBytes(pdf), { flag: 'wx', mode: 0o600 });

      const signedAt = new Date();
      const answers = {
        ...submittedAnswers,
        fullName: request.clinicUser.displayName,
        email: request.clinicUser.email
      };
      const document = { schemaVersion: 2, answers, signedAt: signedAt.toISOString() };
      const pdfHash = createHash('sha256').update(pdf).digest('hex');
      await client.query(
        `INSERT INTO patient_intake_records
         (id, patient_user_id, appointment_id, form_version, payload_schema_version,
          encrypted_payload, pdf_storage_key, pdf_sha256, supersedes_id, consent_version, signed_at, idempotency_key_hash)
         VALUES ($1, $2, $3, $4, 2, $5, $6, $7, $8, $9, $10, $11)`,
        [
          intakeId, request.clinicUser.id, request.params.id, formVersion,
          security.encrypt(document), storageKey, pdfHash,
          latest.rows[0]?.id || null, '1.0', signedAt, keyHash
        ]
      );

      await persistNormalizedIntake(client, request.clinicUser, request.params.id, intakeId, answers, signedAt);
      await client.query(
        `INSERT INTO patient_documents
         (id, patient_user_id, intake_id, appointment_id, document_type, mime_type,
          storage_key, file_size, sha256, status)
         VALUES ($1, $2, $3, $4, 'health_intake_pdf', 'application/pdf', $5, $6, $7, 'stored')`,
        [randomUUID(), request.clinicUser.id, intakeId, request.params.id, storageKey, pdf.length, pdfHash]
      );

      if (keyHash) {
        await client.query(
          `INSERT INTO patient_intake_idempotency_keys
           (key_hash, patient_user_id, appointment_id, intake_id, status, response_body, expires_at)
           VALUES ($1, $2, $3, $4, 201, $5, now() + interval '24 hours')
           ON CONFLICT (key_hash) DO NOTHING`,
          [keyHash, request.clinicUser.id, request.params.id, intakeId,
            { intakeId, formVersion, idempotent: true }]
        );
      }

      await audit(client, request.clinicUser.id, 'patient.intake.submit', 'intake', intakeId);
      await client.query('COMMIT');
      transactionStarted = false;
      client.release();
      clientReleased = true;
      const notificationStatus = await notifyTherapists(
        app, 'A patient submitted an intake form that is ready for therapist review.'
      );
      const responseBody = { intakeId, formVersion, notificationStatus };
      if (keyHash) {
        await app.pg.query(
          `UPDATE patient_intake_idempotency_keys SET response_body = $2
           WHERE key_hash = $1 AND intake_id = $3`,
          [keyHash, responseBody, intakeId]
        );
      }
      return reply.code(201).send(responseBody);
    } catch (error) {
      if (transactionStarted) await rollback(client, request.log);
      if (filePath) await unlink(filePath).catch(() => {});
      request.log.error({ err: error }, 'Patient health intake could not be saved');
      return reply.code(503).send({ error: 'Health intake submission is temporarily unavailable' });
    } finally {
      if (!clientReleased) client.release();
    }
  });

  app.get('/api/v1/patient/appointments/:id/intake.pdf', {
    preHandler: requireRole(app, ['patient'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT id, form_version AS "formVersion", pdf_storage_key AS "storageKey",
          pdf_sha256 AS "pdfSha256"
         FROM patient_intake_records
         WHERE appointment_id = $1 AND patient_user_id = $2
         ORDER BY form_version DESC LIMIT 1`,
        [request.params.id, request.clinicUser.id]
      );
      if (!rows.length || !rows[0].storageKey) return reply.code(404).send({ error: 'Health intake PDF not found' });
      const pdf = await readClinicalPdf(config, security, rows[0].storageKey, rows[0].pdfSha256);
      await audit(app.pg, request.clinicUser.id, 'patient.intake.pdf.download', 'intake', rows[0].id);
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', `attachment; filename="HealthHistory_${rows[0].formVersion}.pdf"`);
      return reply.send(pdf);
    } catch (error) {
      request.log.error({ err: error }, 'Patient health intake PDF could not be loaded');
      return reply.code(503).send({ error: 'Health intake PDF is temporarily unavailable' });
    }
  });

  app.post('/api/v1/patient/appointments/:id/intake', {
    preHandler: requireRole(app, ['patient'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['conditions', 'medications', 'allergies', 'emergencyContact', 'signatureName', 'confirmed'],
        properties: {
          conditions: textArray,
          medications: textArray,
          allergies: textArray,
          emergencyContact: { type: 'string', maxLength: 300 },
          treatmentPreferences: { type: 'string', maxLength: 2000 },
          signatureName: { type: 'string', minLength: 2, maxLength: 120 },
          confirmed: { type: 'boolean', const: true }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const appointment = await patientAppointment(app.pg, request.clinicUser.id, request.params.id);
      if (!appointment || !['confirmed', 'pending'].includes(appointment.status)) {
        return reply.code(404).send({ error: 'An eligible appointment was not found' });
      }
      const latest = await app.pg.query(
        'SELECT id, form_version FROM patient_intake_records WHERE appointment_id = $1 ORDER BY form_version DESC LIMIT 1',
        [request.params.id]
      );
      const version = (latest.rows[0]?.form_version || 0) + 1;
      const id = randomUUID();
      await app.pg.query(
        `INSERT INTO patient_intake_records
         (id, patient_user_id, appointment_id, form_version, encrypted_payload, supersedes_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          id, request.clinicUser.id, request.params.id, version,
          security.encrypt({ ...request.body, signedAt: new Date().toISOString() }),
          latest.rows[0]?.id || null
        ]
      );
      await audit(app.pg, request.clinicUser.id, 'patient.intake.submit', 'intake', id);
      const notificationStatus = await notifyTherapists(
        app, 'A patient submitted an intake form that is ready for therapist review.'
      );
      return reply.code(201).send({ intakeId: id, formVersion: version, notificationStatus });
    } catch (error) {
      request.log.error({ err: error }, 'Patient intake could not be saved');
      return reply.code(503).send({ error: 'Intake submission is temporarily unavailable' });
    }
  });

  app.post('/api/v1/patient/appointments/:id/consent', {
    preHandler: requireRole(app, ['patient'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['treatmentConsent', 'signatureName', 'confirmed'],
        additionalProperties: false,
        properties: {
          treatmentConsent: { type: 'string', minLength: 10, maxLength: 4000 },
          signatureName: { type: 'string', minLength: 2, maxLength: 120 },
          confirmed: { type: 'boolean', const: true }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const appointment = await patientAppointment(app.pg, request.clinicUser.id, request.params.id);
      if (!appointment || appointment.status !== 'confirmed') {
        return reply.code(404).send({ error: 'A confirmed appointment was not found' });
      }
      const result = await app.pg.query(
        'SELECT COALESCE(MAX(consent_version), 0)::integer + 1 AS version FROM treatment_consents WHERE appointment_id = $1',
        [request.params.id]
      );
      const id = randomUUID();
      await app.pg.query(
        `INSERT INTO treatment_consents
         (id, patient_user_id, appointment_id, consent_version, encrypted_payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          id, request.clinicUser.id, request.params.id, result.rows[0].version,
          security.encrypt({ ...request.body, signedAt: new Date().toISOString() })
        ]
      );
      await audit(app.pg, request.clinicUser.id, 'patient.consent.submit', 'consent', id);
      const notificationStatus = await notifyTherapists(
        app, 'A patient signed treatment consent for a scheduled appointment.'
      );
      return reply.code(201).send({
        consentId: id,
        consentVersion: result.rows[0].version,
        notificationStatus
      });
    } catch (error) {
      request.log.error({ err: error }, 'Patient consent could not be saved');
      return reply.code(503).send({ error: 'Consent submission is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/dashboard', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fromDate: { type: 'string', format: 'date' },
          toDate: { type: 'string', format: 'date' }
        }
      }
    }
  }, async (request, reply) => {
    const { fromDate, toDate } = request.query;
    if (fromDate && toDate && fromDate > toDate) {
      return reply.code(400).send({ error: 'From date must be on or before to date' });
    }
    try {
      const { rows } = await app.pg.query(
        `SELECT a.id, a.client_name AS "patientName", a.client_email AS "patientEmail",
                a.client_phone AS "patientPhone", a.status, s.name AS service,
                a.duration_minutes AS "durationMinutes",
                to_char(a.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
                a.patient_user_id AS "patientUserId",
                EXISTS (SELECT 1 FROM patient_intake_records i WHERE i.appointment_id = a.id) AS "intakeComplete",
                EXISTS (SELECT 1 FROM treatment_consents c WHERE c.appointment_id = a.id) AS "consentComplete",
                EXISTS (SELECT 1 FROM soap_notes n WHERE n.appointment_id = a.id) AS "noteExists",
                i.status AS "invoiceStatus"
         FROM appointments a JOIN services s ON s.id = a.service_id
         LEFT JOIN clinic_invoices i ON i.appointment_id = a.id
         WHERE ($1::date IS NULL OR a.start_at >= $1::date)
           AND ($2::date IS NULL OR a.start_at < $2::date + interval '1 day')
           AND ($1::date IS NOT NULL OR a.start_at >= now() - interval '90 days')
         ORDER BY (a.status = 'pending') DESC,
                  (a.start_at >= now()) DESC,
                  CASE WHEN a.start_at >= now() THEN a.start_at END ASC,
                  a.start_at DESC
         LIMIT 200`,
        [fromDate || null, toDate || null]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.dashboard.read', 'appointment', null);
      return { appointments: rows };
    } catch (error) {
      request.log.error({ err: error }, 'Therapist dashboard could not be loaded');
      return reply.code(503).send({ error: 'Dashboard is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { search: { type: 'string', maxLength: 100 } }
      }
    }
  }, async (request, reply) => {
    const search = request.query.search?.trim() || '';
    if (search && search.length < 2) {
      return reply.code(400).send({ error: 'Enter at least two characters to search patients' });
    }
    try {
      const { rows } = await app.pg.query(
        `SELECT u.id, u.display_name AS "displayName", u.email, u.phone,
                COUNT(a.id)::integer AS "appointmentCount",
                to_char(MAX(a.start_at), 'YYYY-MM-DD"T"HH24:MI:SS') AS "lastAppointmentAt"
         FROM clinic_users u
         LEFT JOIN appointments a ON a.patient_user_id = u.id
         WHERE u.role = 'patient' AND u.active = true
           AND ($1 = '' OR (
             position(lower($1) in lower(u.display_name)) > 0
             OR position(lower($1) in lower(u.email)) > 0
             OR position(lower($1) in lower(COALESCE(u.phone, ''))) > 0
           ))
         GROUP BY u.id
         ORDER BY u.display_name
         LIMIT 100`,
        [search]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.search', 'patient', null);
      return { patients: rows };
    } catch (error) {
      request.log.error({ err: error }, 'Patient search could not be completed');
      return reply.code(503).send({ error: 'Patient search is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients/:id/file', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT id, display_name AS "displayName", email, phone, created_at AS "createdAt"
         FROM clinic_users WHERE id = $1 AND role = 'patient' AND active = true`,
        [request.params.id]
      );
      if (!rows.length) return reply.code(404).send({ error: 'Patient not found' });
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.file.read', 'patient', request.params.id);
      return { patient: rows[0] };
    } catch (error) {
      request.log.error({ err: error }, 'Client file contact details could not be loaded');
      return reply.code(503).send({ error: 'Client file is temporarily unavailable' });
    }
  });

  app.patch('/api/v1/therapist/patients/:id/file', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['displayName', 'phone'],
        additionalProperties: false,
        properties: {
          displayName: { type: 'string', minLength: 2, maxLength: 120 },
          phone: { type: 'string', minLength: 7, maxLength: 30, pattern: '^[+()0-9 .-]+$' }
        }
      }
    }
  }, async (request, reply) => {
    const displayName = request.body.displayName.trim();
    const phone = request.body.phone.trim();
    if (displayName.length < 2 || (phone.match(/\d/g) || []).length < 7) {
      return reply.code(400).send({ error: 'Enter a valid name and phone number' });
    }
    try {
      const { rows } = await app.pg.query(
        `UPDATE clinic_users SET display_name = $2, phone = $3, updated_at = now()
         WHERE id = $1 AND role = 'patient' AND active = true
         RETURNING id, display_name AS "displayName", email, phone`,
        [request.params.id, displayName, phone]
      );
      if (!rows.length) return reply.code(404).send({ error: 'Patient not found' });
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.contact.update', 'patient', request.params.id);
      return { patient: rows[0] };
    } catch (error) {
      request.log.error({ err: error }, 'Client contact details could not be updated');
      return reply.code(503).send({ error: 'Client contact details are temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients/:id/forms', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT a.id AS "appointmentId", a.status, s.name AS service,
                to_char(a.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
                i.form_version AS "intakeVersion", i.submitted_at AS "intakeSubmittedAt",
                i.encrypted_payload AS "intakePayload",
                c.consent_version AS "consentVersion", c.signed_at AS "consentSignedAt",
                c.encrypted_payload AS "consentPayload"
         FROM appointments a
         JOIN services s ON s.id = a.service_id
         LEFT JOIN LATERAL (
           SELECT form_version, submitted_at, encrypted_payload
           FROM patient_intake_records WHERE appointment_id = a.id
           ORDER BY form_version DESC LIMIT 1
         ) i ON true
         LEFT JOIN LATERAL (
           SELECT consent_version, signed_at, encrypted_payload
           FROM treatment_consents WHERE appointment_id = a.id
           ORDER BY consent_version DESC LIMIT 1
         ) c ON true
         WHERE a.patient_user_id = $1
         ORDER BY a.start_at DESC LIMIT 100`,
        [request.params.id]
      );
      if (!rows.length) {
        const patient = await app.pg.query(
          `SELECT 1 FROM clinic_users WHERE id = $1 AND role = 'patient' AND active = true`,
          [request.params.id]
        );
        if (!patient.rows.length) return reply.code(404).send({ error: 'Patient not found' });
      }
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.forms.read', 'patient', request.params.id);
      return {
        forms: rows.map(row => ({
          appointmentId: row.appointmentId,
          status: row.status,
          service: row.service,
          startAt: row.startAt,
          intake: row.intakePayload ? {
            version: row.intakeVersion,
            submittedAt: row.intakeSubmittedAt,
            ...security.decrypt(row.intakePayload)
          } : null,
          consent: row.consentPayload ? {
            version: row.consentVersion,
            signedAt: row.consentSignedAt,
            ...security.decrypt(row.consentPayload)
          } : null
        }))
      };
    } catch (error) {
      request.log.error({ err: error }, 'Client file forms could not be loaded');
      return reply.code(503).send({ error: 'Client file forms are temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients/:id/memos', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT m.id, m.encrypted_payload AS payload, m.created_at AS "createdAt",
                u.display_name AS author
         FROM clinic_patient_memos m JOIN clinic_users u ON u.id = m.author_user_id
         WHERE m.patient_user_id = $1 ORDER BY m.created_at DESC LIMIT 200`,
        [request.params.id]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.memos.read', 'patient', request.params.id);
      return { memos: rows.map(row => ({
        id: row.id, createdAt: row.createdAt, author: row.author, ...security.decrypt(row.payload)
      })) };
    } catch (error) {
      request.log.error({ err: error }, 'Client file memos could not be loaded');
      return reply.code(503).send({ error: 'Client file memos are temporarily unavailable' });
    }
  });

  app.post('/api/v1/therapist/patients/:id/memos', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['title', 'body'],
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 160 },
          body: { type: 'string', minLength: 1, maxLength: 10000 }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const patient = await app.pg.query(
        `SELECT 1 FROM clinic_users WHERE id = $1 AND role = 'patient' AND active = true`,
        [request.params.id]
      );
      if (!patient.rows.length) return reply.code(404).send({ error: 'Patient not found' });
      const id = randomUUID();
      await app.pg.query(
        `INSERT INTO clinic_patient_memos (id, patient_user_id, author_user_id, encrypted_payload)
         VALUES ($1, $2, $3, $4)`,
        [id, request.params.id, request.clinicUser.id, security.encrypt({
          title: request.body.title.trim(), body: request.body.body.trim()
        })]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.memo.create', 'patient_memo', id);
      return reply.code(201).send({ memoId: id });
    } catch (error) {
      request.log.error({ err: error }, 'Client file memo could not be saved');
      return reply.code(503).send({ error: 'Client file memo is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients/:id/files', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT id, created_at AS "createdAt", encrypted_payload AS payload FROM clinic_patient_files
         WHERE patient_user_id = $1 ORDER BY created_at DESC LIMIT 100`,
        [request.params.id]
      );
      const files = rows.map(row => {
        const payload = security.decrypt(row.payload);
        return {
          id: row.id, createdAt: row.createdAt, fileName: payload.fileName,
          contentType: payload.contentType, sizeBytes: payload.sizeBytes
        };
      });
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.files.read', 'patient', request.params.id);
      return { files };
    } catch (error) {
      request.log.error({ err: error }, 'Client file uploads could not be loaded');
      return reply.code(503).send({ error: 'Client file uploads are temporarily unavailable' });
    }
  });

  app.post('/api/v1/therapist/patients/:id/files', {
    bodyLimit: 7200000,
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['fileName', 'contentType', 'contentBase64'],
        additionalProperties: false,
        properties: {
          fileName: { type: 'string', minLength: 1, maxLength: 180 },
          contentType: {
            type: 'string',
            enum: [
              'application/pdf', 'image/jpeg', 'image/png', 'text/plain', 'text/csv',
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            ]
          },
          contentBase64: { type: 'string', minLength: 4, maxLength: 6990508 }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const patient = await app.pg.query(
        `SELECT 1 FROM clinic_users WHERE id = $1 AND role = 'patient' AND active = true`,
        [request.params.id]
      );
      if (!patient.rows.length) return reply.code(404).send({ error: 'Patient not found' });
      const { fileName, contentType, contentBase64 } = request.body;
      if (/[\\/\u0000-\u001f\u007f]/.test(fileName)
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(contentBase64)) {
        return reply.code(400).send({ error: 'File name or encoded file data is invalid' });
      }
      const contents = Buffer.from(contentBase64, 'base64');
      if (!contents.length || contents.length > 5 * 1024 * 1024
        || contents.toString('base64') !== contentBase64) {
        return reply.code(400).send({ error: 'Uploads must be between 1 byte and 5 MB' });
      }
      const id = randomUUID();
      await app.pg.query(
        `INSERT INTO clinic_patient_files (id, patient_user_id, uploaded_by, encrypted_payload)
         VALUES ($1, $2, $3, $4)`,
        [id, request.params.id, request.clinicUser.id, security.encrypt({
          fileName, contentType, sizeBytes: contents.length, contentBase64
        })]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.file.upload', 'patient_file', id);
      return reply.code(201).send({ fileId: id });
    } catch (error) {
      request.log.error({ err: error }, 'Client file upload could not be saved');
      return reply.code(503).send({ error: 'Client file upload is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients/:id/files/:fileId', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: { type: 'object', required: ['id', 'fileId'], additionalProperties: false, properties: { id: { type: 'string', format: 'uuid' }, fileId: { type: 'string', format: 'uuid' } } } }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT encrypted_payload FROM clinic_patient_files
         WHERE id = $1 AND patient_user_id = $2`,
        [request.params.fileId, request.params.id]
      );
      if (!rows.length) return reply.code(404).send({ error: 'Client file upload not found' });
      const file = security.decrypt(rows[0].encrypted_payload);
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.file.download', 'patient_file', request.params.fileId);
      return {
        fileName: file.fileName, contentType: file.contentType,
        contentBase64: file.contentBase64
      };
    } catch (error) {
      request.log.error({ err: error }, 'Client file upload could not be downloaded');
      return reply.code(503).send({ error: 'Client file download is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients/:id/communications', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT c.id, c.appointment_id AS "appointmentId", c.occurred_at AS "occurredAt",
                c.encrypted_payload AS payload, u.display_name AS author
         FROM clinic_patient_communications c
         JOIN clinic_users u ON u.id = c.author_user_id
         WHERE c.patient_user_id = $1 ORDER BY c.occurred_at DESC LIMIT 200`,
        [request.params.id]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.communications.read', 'patient', request.params.id);
      return { communications: rows.map(row => ({
        id: row.id, appointmentId: row.appointmentId, occurredAt: row.occurredAt,
        author: row.author, ...security.decrypt(row.payload)
      })) };
    } catch (error) {
      request.log.error({ err: error }, 'Client communication log could not be loaded');
      return reply.code(503).send({ error: 'Client communication log is temporarily unavailable' });
    }
  });

  app.post('/api/v1/therapist/patients/:id/communications', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['channel', 'direction', 'status', 'summary', 'occurredAt'],
        additionalProperties: false,
        properties: {
          channel: { type: 'string', enum: ['email', 'phone', 'text', 'in_person', 'other'] },
          direction: { type: 'string', enum: ['inbound', 'outbound'] },
          status: { type: 'string', enum: ['completed', 'delivered', 'left_message', 'no_answer', 'failed'] },
          summary: { type: 'string', minLength: 1, maxLength: 4000 },
          occurredAt: { type: 'string', format: 'date-time' },
          appointmentId: { type: 'string', format: 'uuid' }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const patient = await app.pg.query(
        `SELECT 1 FROM clinic_users WHERE id = $1 AND role = 'patient' AND active = true`,
        [request.params.id]
      );
      if (!patient.rows.length) return reply.code(404).send({ error: 'Patient not found' });
      if (request.body.appointmentId) {
        const appointment = await app.pg.query(
          `SELECT 1 FROM appointments WHERE id = $1 AND patient_user_id = $2`,
          [request.body.appointmentId, request.params.id]
        );
        if (!appointment.rows.length) return reply.code(400).send({ error: 'Appointment does not belong to this patient' });
      }
      const id = randomUUID();
      const { appointmentId, occurredAt, ...payload } = request.body;
      await app.pg.query(
        `INSERT INTO clinic_patient_communications
         (id, patient_user_id, author_user_id, appointment_id, encrypted_payload, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, request.params.id, request.clinicUser.id, appointmentId || null, security.encrypt(payload), occurredAt]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.communication.create', 'patient_communication', id);
      return reply.code(201).send({ communicationId: id });
    } catch (error) {
      request.log.error({ err: error }, 'Client communication could not be saved');
      return reply.code(503).send({ error: 'Client communication is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients/:id/appointments', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const patient = await app.pg.query(
        `SELECT id FROM clinic_users WHERE id = $1 AND role = 'patient' AND active = true`,
        [request.params.id]
      );
      if (!patient.rows.length) return reply.code(404).send({ error: 'Patient not found' });
      const { rows } = await app.pg.query(
        `SELECT a.id, a.status, s.name AS service,
                a.duration_minutes AS "durationMinutes",
                to_char(a.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
                n.status AS "noteStatus", n.updated_at AS "noteUpdatedAt",
                i.status AS "invoiceStatus"
         FROM appointments a
         JOIN services s ON s.id = a.service_id
         LEFT JOIN soap_notes n ON n.appointment_id = a.id
         LEFT JOIN clinic_invoices i ON i.appointment_id = a.id
         WHERE a.patient_user_id = $1
         ORDER BY a.start_at DESC
         LIMIT 100`,
        [request.params.id]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.appointments.read', 'patient', request.params.id);
      return { appointments: rows };
    } catch (error) {
      request.log.error({ err: error }, 'Patient appointments could not be loaded');
      return reply.code(503).send({ error: 'Patient appointments are temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/patients/:id/soap-notes', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT n.id, n.appointment_id AS "appointmentId",
                n.note_mode AS mode, n.status, n.encrypted_payload AS payload,
                n.created_at AS "createdAt", n.updated_at AS "updatedAt",
                n.signed_at AS "signedAt", s.name AS service,
                to_char(a.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "appointmentAt",
                u.display_name AS "therapistName"
         FROM soap_notes n
         JOIN appointments a ON a.id = n.appointment_id
         JOIN services s ON s.id = a.service_id
         JOIN clinic_users u ON u.id = n.therapist_user_id
         WHERE n.patient_user_id = $1 AND a.patient_user_id = $1
         ORDER BY a.start_at DESC
         LIMIT 100`,
        [request.params.id]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.patient.soap_history.read', 'patient', request.params.id);
      return {
        notes: rows.map(row => ({
          id: row.id,
          appointmentId: row.appointmentId,
          mode: row.mode,
          status: row.status,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          signedAt: row.signedAt,
          service: row.service,
          appointmentAt: row.appointmentAt,
          therapistName: row.therapistName,
          ...security.decrypt(row.payload)
        }))
      };
    } catch (error) {
      request.log.error({ err: error }, 'Patient SOAP history could not be loaded');
      return reply.code(503).send({ error: 'Patient SOAP history is temporarily unavailable' });
    }
  });

  app.post('/api/v1/therapist/appointments/:id/complete', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    const client = await app.pg.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT a.id, a.patient_user_id, a.status,
                EXISTS (SELECT 1 FROM patient_intake_records i WHERE i.appointment_id = a.id) AS has_intake,
                EXISTS (SELECT 1 FROM treatment_consents c WHERE c.appointment_id = a.id) AS has_consent
         FROM appointments a WHERE a.id = $1 FOR UPDATE`,
        [request.params.id]
      );
      if (!rows.length || rows[0].status !== 'confirmed' || !rows[0].patient_user_id) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'A patient-linked confirmed appointment is required' });
      }
      if (!rows[0].has_intake || !rows[0].has_consent) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Patient intake and treatment consent must be recorded before completion' });
      }
      await client.query(
        `UPDATE appointments SET status = 'completed', updated_at = now() WHERE id = $1`,
        [request.params.id]
      );
      await audit(client, request.clinicUser.id, 'therapist.appointment.complete', 'appointment', request.params.id);
      await client.query('COMMIT');
      return { appointmentId: request.params.id, status: 'completed' };
    } catch (error) {
      await rollback(client, request.log);
      request.log.error({ err: error }, 'Appointment could not be completed');
      return reply.code(503).send({ error: 'Appointment completion is temporarily unavailable' });
    } finally {
      client.release();
    }
  });

  app.get('/api/v1/therapist/appointments/:id/intake', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT i.id, i.form_version AS "formVersion", i.encrypted_payload AS payload,
                i.payload_schema_version AS "schemaVersion",
                i.pdf_storage_key AS "pdfStorageKey",
                i.submitted_at AS "submittedAt"
         FROM patient_intake_records i JOIN appointments a ON a.id = i.appointment_id
         WHERE i.appointment_id = $1 ORDER BY i.form_version DESC LIMIT 1`,
        [request.params.id]
      );
      if (!rows.length) return reply.code(404).send({ error: 'Intake record not found' });
      await audit(app.pg, request.clinicUser.id, 'therapist.intake.read', 'intake', rows[0].id);
      return {
        intake: {
          id: rows[0].id,
          formVersion: rows[0].formVersion,
          schemaVersion: rows[0].schemaVersion,
          submittedAt: rows[0].submittedAt,
          pdfAvailable: Boolean(rows[0].pdfStorageKey),
          ...security.decrypt(rows[0].payload)
        }
      };
    } catch (error) {
      request.log.error({ err: error }, 'Therapist could not read intake record');
      return reply.code(503).send({ error: 'Intake record is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/appointments/:id/intake.pdf', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT i.id, i.form_version AS "formVersion", i.pdf_storage_key AS "storageKey",
          i.pdf_sha256 AS "pdfSha256"
         FROM patient_intake_records i JOIN appointments a ON a.id = i.appointment_id
         WHERE a.id = $1 ORDER BY i.form_version DESC LIMIT 1`,
        [request.params.id]
      );
      if (!rows.length || !rows[0].storageKey) return reply.code(404).send({ error: 'Health intake PDF not found' });
      const pdf = await readClinicalPdf(config, security, rows[0].storageKey, rows[0].pdfSha256);
      await audit(app.pg, request.clinicUser.id, 'therapist.intake.pdf.download', 'intake', rows[0].id);
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', `attachment; filename="HealthHistory_${rows[0].formVersion}.pdf"`);
      return reply.send(pdf);
    } catch (error) {
      request.log.error({ err: error }, 'Therapist health intake PDF could not be loaded');
      return reply.code(503).send({ error: 'Health intake PDF is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/appointments/:id/consent', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT id, consent_version AS version, encrypted_payload AS payload, signed_at AS "signedAt"
         FROM treatment_consents WHERE appointment_id = $1
         ORDER BY consent_version DESC LIMIT 1`,
        [request.params.id]
      );
      if (!rows.length) return reply.code(404).send({ error: 'Consent record not found' });
      await audit(app.pg, request.clinicUser.id, 'therapist.consent.read', 'consent', rows[0].id);
      return {
        consent: {
          id: rows[0].id,
          version: rows[0].version,
          signedAt: rows[0].signedAt,
          ...security.decrypt(rows[0].payload)
        }
      };
    } catch (error) {
      request.log.error({ err: error }, 'Therapist could not read consent record');
      return reply.code(503).send({ error: 'Consent record is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/appointments/:id/soap', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const appointment = await app.pg.query(
        `SELECT patient_user_id, status FROM appointments WHERE id = $1`,
        [request.params.id]
      );
      if (!appointment.rows.length || !appointment.rows[0].patient_user_id) {
        return reply.code(404).send({ error: 'Patient appointment not found' });
      }
      if (!['confirmed', 'completed'].includes(appointment.rows[0].status)) {
        return reply.code(409).send({ error: 'SOAP notes are available for confirmed or completed appointments' });
      }
      const { rows } = await app.pg.query(
        `SELECT id, note_mode AS mode, encrypted_payload AS payload, status,
                created_at AS "createdAt", updated_at AS "updatedAt", signed_at AS "signedAt"
         FROM soap_notes WHERE appointment_id = $1`,
        [request.params.id]
      );
      if (!rows.length) return { note: null };
      await audit(app.pg, request.clinicUser.id, 'therapist.soap.read', 'soap_note', rows[0].id);
      return {
        note: {
          id: rows[0].id,
          mode: rows[0].mode,
          status: rows[0].status,
          createdAt: rows[0].createdAt,
          updatedAt: rows[0].updatedAt,
          signedAt: rows[0].signedAt,
          ...security.decrypt(rows[0].payload)
        }
      };
    } catch (error) {
      request.log.error({ err: error }, 'SOAP note could not be loaded');
      return reply.code(503).send({ error: 'SOAP note is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/appointments/:id/soap/versions', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT v.id, v.version, v.note_mode AS mode, v.note_status AS status,
                v.created_at AS "createdAt", v.encrypted_payload AS payload,
                u.display_name AS author
         FROM soap_note_versions v
         JOIN soap_notes n ON n.id = v.soap_note_id
         JOIN clinic_users u ON u.id = v.therapist_user_id
         WHERE n.appointment_id = $1 AND n.patient_user_id IS NOT NULL
         ORDER BY v.version DESC`,
        [request.params.id]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.soap.versions.read', 'appointment', request.params.id);
      return {
        versions: rows.map(row => ({
          id: row.id,
          version: row.version,
          mode: row.mode,
          status: row.status,
          createdAt: row.createdAt,
          author: row.author,
          ...security.decrypt(row.payload)
        }))
      };
    } catch (error) {
      request.log.error({ err: error }, 'SOAP note version history could not be loaded');
      return reply.code(503).send({ error: 'SOAP note version history is temporarily unavailable' });
    }
  });

  app.put('/api/v1/therapist/appointments/:id/soap', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['mode', 'subjective', 'objective', 'assessment', 'plan'],
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['quick', 'advanced'] },
          templateId: {
            type: 'string',
            enum: ['basic_soap', 'clinical_soap', 'detailed_soap', 'follow_up', 'general_note', 'massage_soap', 'massage_follow_up']
          },
          subjective: { type: 'string', maxLength: 10000 },
          objective: { type: 'string', maxLength: 10000 },
          treatment: { type: 'string', maxLength: 10000 },
          assessment: { type: 'string', maxLength: 10000 },
          plan: { type: 'string', maxLength: 10000 },
          techniques: textArray,
          pressure: { type: 'string', maxLength: 100 },
          areasTreated: textArray,
          bodyMap: {
            type: 'array',
            maxItems: 100,
            items: {
              type: 'object',
              required: ['area', 'finding'],
              additionalProperties: false,
              properties: {
                area: { type: 'string', maxLength: 100 },
                finding: { type: 'string', maxLength: 1000 }
              }
            }
          },
          followUp: { type: 'string', maxLength: 4000 }
        }
      }
    }
  }, async (request, reply) => {
    const client = await app.pg.connect();
    try {
      await client.query('BEGIN');
      const appointment = await client.query(
        `SELECT id, patient_user_id, status FROM appointments WHERE id = $1 FOR UPDATE`,
        [request.params.id]
      );
      if (!appointment.rows.length || !appointment.rows[0].patient_user_id
        || !['confirmed', 'completed'].includes(appointment.rows[0].status)) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'A patient-linked confirmed or completed appointment is required' });
      }
      const existing = await client.query(
        'SELECT id, status, therapist_user_id AS "therapistUserId" FROM soap_notes WHERE appointment_id = $1',
        [request.params.id]
      );
      if (existing.rows[0]?.status === 'signed') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Signed notes are immutable; create an amendment instead' });
      }
      if (existing.rows[0] && existing.rows[0].therapistUserId !== request.clinicUser.id) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'This draft belongs to another therapist' });
      }
      const payload = {
        ...request.body,
        templateId: request.body.templateId || 'massage_soap',
        treatment: request.body.treatment || ''
      };
      const noteId = existing.rows[0]?.id || randomUUID();
      const encryptedPayload = security.encrypt(payload);
      const saved = await client.query(
        `INSERT INTO soap_notes
         (id, appointment_id, patient_user_id, therapist_user_id, note_mode, encrypted_payload, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'draft')
         ON CONFLICT (appointment_id) DO UPDATE SET
           note_mode = EXCLUDED.note_mode, encrypted_payload = EXCLUDED.encrypted_payload,
           updated_at = now()
         WHERE soap_notes.status = 'draft'
           AND soap_notes.therapist_user_id = EXCLUDED.therapist_user_id
         RETURNING id`,
        [
          noteId, request.params.id, appointment.rows[0].patient_user_id,
          request.clinicUser.id, request.body.mode, encryptedPayload
        ]
      );
      if (!saved.rows.length) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'The SOAP note changed; reload it before saving' });
      }
      const { rows: versionRows } = await client.query(
        'SELECT COALESCE(MAX(version), 0)::integer + 1 AS version FROM soap_note_versions WHERE soap_note_id = $1',
        [saved.rows[0].id]
      );
      const version = versionRows[0].version;
      await client.query(
        `INSERT INTO soap_note_versions
         (id, soap_note_id, version, therapist_user_id, note_mode, note_status, encrypted_payload)
         VALUES ($1, $2, $3, $4, $5, 'draft', $6)`,
        [randomUUID(), saved.rows[0].id, version, request.clinicUser.id, request.body.mode, encryptedPayload]
      );
      await audit(client, request.clinicUser.id, 'therapist.soap.save_draft', 'soap_note', saved.rows[0].id);
      await client.query('COMMIT');
      return reply.code(existing.rows.length ? 200 : 201).send({
        noteId: saved.rows[0].id, status: 'draft', version
      });
    } catch (error) {
      await rollback(client, request.log);
      request.log.error({ err: error }, 'SOAP draft could not be saved');
      return reply.code(503).send({ error: 'SOAP draft is temporarily unavailable' });
    } finally {
      client.release();
    }
  });

  app.post('/api/v1/therapist/appointments/:id/soap/sign', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    const client = await app.pg.connect();
    try {
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT n.id, n.note_mode AS mode, n.encrypted_payload AS payload
       FROM soap_notes n JOIN appointments a ON a.id = n.appointment_id
       WHERE n.appointment_id = $1 AND n.status = 'draft'
         AND n.therapist_user_id = $2 AND a.patient_user_id = n.patient_user_id
       FOR UPDATE OF n`,
      [request.params.id, request.clinicUser.id]
    );
    if (!current.rows.length) {
      await client.query('ROLLBACK');
      return reply.code(409).send({ error: 'A draft note for this therapist was not found' });
    }
    const { rows } = await client.query(
      `UPDATE soap_notes SET status = 'signed', signed_at = now(), signed_by = $2, updated_at = now()
       WHERE appointment_id = $1 AND status = 'draft' AND therapist_user_id = $2
       RETURNING id, signed_at AS "signedAt"`,
      [request.params.id, request.clinicUser.id]
    );
    const { rows: versionRows } = await client.query(
      'SELECT COALESCE(MAX(version), 0)::integer + 1 AS version FROM soap_note_versions WHERE soap_note_id = $1',
      [rows[0].id]
    );
    await client.query(
      `INSERT INTO soap_note_versions
       (id, soap_note_id, version, therapist_user_id, note_mode, note_status, encrypted_payload)
       VALUES ($1, $2, $3, $4, $5, 'signed', $6)`,
      [
        randomUUID(), rows[0].id, versionRows[0].version, request.clinicUser.id,
        current.rows[0].mode, current.rows[0].payload
      ]
    );
    await audit(client, request.clinicUser.id, 'therapist.soap.sign', 'soap_note', rows[0].id);
    await client.query('COMMIT');
    return { noteId: rows[0].id, signedAt: rows[0].signedAt, status: 'signed' };
    } catch (error) {
    await rollback(client, request.log);
    request.log.error({ err: error }, 'SOAP note could not be signed');
    return reply.code(503).send({ error: 'SOAP note could not be signed' });
    } finally {
    client.release();
    }
  });

  app.post('/api/v1/therapist/appointments/:id/soap/amendments', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['reason', 'content'],
        additionalProperties: false,
        properties: {
          reason: { type: 'string', minLength: 5, maxLength: 500 },
          content: {
            type: 'object',
            minProperties: 1,
            additionalProperties: false,
            properties: {
              subjective: { type: 'string', maxLength: 10000 },
              objective: { type: 'string', maxLength: 10000 },
              assessment: { type: 'string', maxLength: 10000 },
              plan: { type: 'string', maxLength: 10000 },
              correction: { type: 'string', maxLength: 10000 }
            }
          }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const note = await app.pg.query(
        `SELECT id FROM soap_notes
         WHERE appointment_id = $1 AND therapist_user_id = $2 AND status = 'signed'`,
        [request.params.id, request.clinicUser.id]
      );
      if (!note.rows.length) return reply.code(404).send({ error: 'Signed note not found' });
      const id = randomUUID();
      await app.pg.query(
        `INSERT INTO soap_note_amendments (id, soap_note_id, author_user_id, encrypted_payload, reason)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, note.rows[0].id, request.clinicUser.id, security.encrypt(request.body.content), request.body.reason.trim()]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.soap.amend', 'soap_note_amendment', id);
      return reply.code(201).send({ amendmentId: id });
    } catch (error) {
      request.log.error({ err: error }, 'SOAP amendment could not be saved');
      return reply.code(503).send({ error: 'SOAP amendment is temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/appointments/:id/soap/amendments', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT a.id, a.reason, a.encrypted_payload AS payload,
                a.created_at AS "createdAt", u.display_name AS author
         FROM soap_note_amendments a
         JOIN soap_notes n ON n.id = a.soap_note_id
         JOIN clinic_users u ON u.id = a.author_user_id
         WHERE n.appointment_id = $1 AND n.therapist_user_id = $2
         ORDER BY a.created_at`,
        [request.params.id, request.clinicUser.id]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.soap.amendments.read', 'soap_note', request.params.id);
      return {
        amendments: rows.map(row => ({
          id: row.id,
          reason: row.reason,
          createdAt: row.createdAt,
          author: row.author,
          content: security.decrypt(row.payload)
        }))
      };
    } catch (error) {
      request.log.error({ err: error }, 'SOAP amendments could not be loaded');
      return reply.code(503).send({ error: 'SOAP amendments are temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/appointments/:id/invoice-draft', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT a.id AS "appointmentId", a.patient_user_id AS "patientUserId",
                a.client_name AS "patientName", a.client_email AS "patientEmail",
                a.client_phone AS "patientPhone", s.name AS service,
                a.duration_minutes AS "durationMinutes",
                to_char(a.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
                to_char(a.start_at, 'YYYY-MM-DD') AS "serviceDate",
                  to_char(a.start_at, 'HH24:MI') AS "serviceTime",
                  intake.encrypted_payload AS "intakePayload"
         FROM appointments a
         JOIN services s ON s.id = a.service_id
                LEFT JOIN LATERAL (
                  SELECT encrypted_payload FROM patient_intake_records
                  WHERE appointment_id = a.id ORDER BY form_version DESC LIMIT 1
                ) intake ON true
         WHERE a.id = $1 AND a.status = 'completed' AND a.patient_user_id IS NOT NULL`,
        [request.params.id]
      );
      if (!rows.length) {
        return reply.code(404).send({ error: 'A completed appointment with a linked client is required' });
      }
      const existing = await app.pg.query(
        'SELECT id FROM clinic_invoices WHERE appointment_id = $1',
        [request.params.id]
      );
      if (existing.rows.length) {
        return reply.code(409).send({ error: 'This appointment already has an invoice', invoiceId: existing.rows[0].id });
      }
      const { intakePayload, ...appointment } = rows[0];
      await audit(app.pg, request.clinicUser.id, 'therapist.invoice.draft.read', 'appointment', appointment.appointmentId);
      const intake = intakePayload ? security.decrypt(intakePayload) : {};
      const answers = intake.answers || intake;
      const patientCity = [answers.addrCity, answers.addrProv, answers.addrPostal].filter(Boolean).join(', ');
      return {
        ...appointment,
        patientAddress: [answers.addrStreet, answers.addrUnit && `Unit ${answers.addrUnit}`].filter(Boolean).join(', '),
        patientCity,
        patientDOB: answers.dob || '',
        insurancePlan: answers.ins1_company || '',
        policyNumber: answers.ins1_policy_num || '',
        referringMD: answers.docName || '',
        therapistName: request.clinicUser.displayName,
        therapistRegistration: request.clinicUser.registrationNumber || '',
        invoiceNumber: `EG-${appointment.serviceDate.replaceAll('-', '')}-${randomUUID().slice(0, 8).toUpperCase()}`
      };
    } catch (error) {
      request.log.error({ err: error }, 'Invoice draft could not be loaded');
      return reply.code(503).send({ error: 'Invoice draft is temporarily unavailable' });
    }
  });

  app.post('/api/v1/therapist/appointments/:id/invoice', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['therapistRegistration'],
        additionalProperties: false,
        properties: {
          invoiceNumber: { type: 'string', minLength: 1, maxLength: 60, pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]*$' },
          amountCents: { type: 'integer', minimum: 1, maximum: 100000000 },
          therapistRegistration: { type: 'string', minLength: 1, maxLength: 100 },
          lineItems: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            items: {
              type: 'object',
              required: ['description', 'amountCents'],
              additionalProperties: false,
              properties: {
                description: { type: 'string', minLength: 1, maxLength: 200 },
                durationMinutes: { type: 'integer', minimum: 1, maximum: 600 },
                amountCents: { type: 'integer', minimum: 1, maximum: 100000000 }
              }
            }
          },
          metadata: {
            type: 'object',
            additionalProperties: false,
            properties: {
              invoiceDate: { type: 'string', format: 'date' },
              invoiceTime: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
              therapistName: { type: 'string', maxLength: 120 },
              patientAddress: { type: 'string', maxLength: 240 },
              patientCity: { type: 'string', maxLength: 120 },
              patientDOB: { type: 'string', format: 'date' },
              insurancePlan: { type: 'string', maxLength: 120 },
              policyNumber: { type: 'string', maxLength: 120 },
              referringMD: { type: 'string', maxLength: 120 },
              signedDate: { type: 'string', format: 'date' },
              signatureDataUrl: { type: 'string', maxLength: 200000, pattern: '^data:image/png;base64,' }
            }
          },
          payments: {
            type: 'array',
            maxItems: 10,
            items: {
              type: 'object',
              required: ['method', 'amountCents'],
              additionalProperties: false,
              properties: {
                method: { type: 'string', enum: ['etransfer', 'insurance', 'cash', 'card', 'other'] },
                amountCents: { type: 'integer', minimum: 1, maximum: 100000000 }
              }
            }
          }
        }
      }
    }
  }, async (request, reply) => {
    const client = await app.pg.connect();
    try {
      await client.query('BEGIN');
      const appointmentResult = await client.query(
        `SELECT a.id, a.patient_user_id AS "patientUserId", a.status,
                a.duration_minutes AS "durationMinutes", a.start_at AS "startAt",
                to_char(a.start_at, 'YYYY-MM-DD') AS "serviceDate", u.email AS "patientEmail",
                s.name AS service
         FROM appointments a
         JOIN clinic_users u ON u.id = a.patient_user_id
         JOIN services s ON s.id = a.service_id
         WHERE a.id = $1 AND a.status = 'completed' AND a.patient_user_id IS NOT NULL
         FOR UPDATE OF a`,
        [request.params.id]
      );
      if (!appointmentResult.rows.length) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'A billable appointment was not found or was already invoiced' });
      }
      const appointment = appointmentResult.rows[0];
      const existing = await client.query(
        'SELECT id FROM clinic_invoices WHERE appointment_id = $1 OR ($2::text IS NOT NULL AND invoice_number = $2)',
        [request.params.id, request.body.invoiceNumber || null]
      );
      if (existing.rows.length) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'This appointment or invoice number has already been used' });
      }

      const lineItems = request.body.lineItems || [{
        description: appointment.service,
        durationMinutes: Number(appointment.durationMinutes),
        amountCents: request.body.amountCents
      }];
      if (lineItems.some(item => !item.amountCents)) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'At least one priced treatment is required' });
      }
      const amountCents = lineItems.reduce((sum, item) => sum + item.amountCents, 0);
      if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > 100000000) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Invoice total must be between $0.01 and $1,000,000.00' });
      }
      const payments = request.body.payments || [];
      const paidCents = payments.reduce((sum, payment) => sum + payment.amountCents, 0);
      if (!Number.isSafeInteger(paidCents) || paidCents > amountCents) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Recorded payments cannot exceed the invoice total' });
      }
      const serviceDate = String(appointment.serviceDate).slice(0, 10);
      const metadata = request.body.metadata || {};
      if (metadata.invoiceDate && metadata.invoiceDate !== serviceDate) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'The service date must match the appointment date' });
      }
      const invoiceNumber = request.body.invoiceNumber?.trim()
        || `EG-${serviceDate.replaceAll('-', '')}-${randomUUID().slice(0, 8).toUpperCase()}`;
      const invoiceId = randomUUID();
      const subtotalCents = Math.round(amountCents * 100 / 113);
      const invoicePayload = {
        invoiceNumber,
        lineItems,
        subtotalCents,
        hstCents: amountCents - subtotalCents,
        metadata
      };
      await client.query(
        `INSERT INTO clinic_invoices
         (id, appointment_id, patient_user_id, therapist_user_id, service_description,
          therapist_registration, service_date, amount_cents, invoice_number, encrypted_payload, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          invoiceId, appointment.id, appointment.patientUserId, request.clinicUser.id,
          appointment.service,
          request.body.therapistRegistration.trim(), serviceDate, amountCents,
          invoiceNumber, security.encrypt(invoicePayload), paidCents === amountCents ? 'paid' : 'open'
        ]
      );

      const issuedReceipts = [];
      let receiptBalanceCents = amountCents;
      for (const payment of payments) {
        const paymentId = randomUUID();
        const receiptId = randomUUID();
        const receiptNumber = `EG-${new Date().getUTCFullYear()}-${paymentId.slice(0, 8).toUpperCase()}`;
        await client.query(
          `INSERT INTO clinic_payments (id, invoice_id, recorded_by, method, amount_cents, received_at)
           VALUES ($1, $2, $3, $4, $5, now())`,
          [paymentId, invoiceId, request.clinicUser.id, payment.method, payment.amountCents]
        );
        await client.query(
          `INSERT INTO clinic_receipts (id, invoice_id, payment_id, issued_by, receipt_number)
           VALUES ($1, $2, $3, $4, $5)`,
          [receiptId, invoiceId, paymentId, request.clinicUser.id, receiptNumber]
        );
        receiptBalanceCents -= payment.amountCents;
        await persistReceiptSnapshot(client, receiptId, security, receiptBalanceCents);
        issuedReceipts.push({ receiptId, receiptNumber });
      }
      await audit(client, request.clinicUser.id, 'therapist.invoice.create', 'invoice', invoiceId);
      await client.query('COMMIT');

      const notificationStatus = paidCents
        ? await notifyOne(app, appointment.patientEmail, 'A payment was recorded with a new ErinGlen Wellness invoice. Sign in to your patient portal to view your receipt.')
        : 'not_sent';
      return reply.code(201).send({
        invoiceId, invoiceNumber, amountCents, paidCents,
        balanceCents: amountCents - paidCents,
        receipts: issuedReceipts,
        notificationStatus
      });
    } catch (error) {
      await rollback(client, request.log);
      if (error.code === '23505') {
        return reply.code(409).send({ error: 'That invoice number has already been used' });
      }
      request.log.error({ err: error }, 'Invoice could not be created');
      return reply.code(503).send({ error: 'Invoice is temporarily unavailable' });
    } finally {
      client.release();
    }
  });

  app.get('/api/v1/therapist/invoices', {
    preHandler: requireRole(app, ['therapist', 'admin'], config)
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT i.id, i.patient_user_id AS "patientUserId",
                i.appointment_id AS "appointmentId", i.service_description AS service,
                i.therapist_registration AS "therapistRegistration", i.service_date AS "serviceDate",
                i.amount_cents AS "amountCents", i.invoice_number AS "invoiceNumber",
                i.encrypted_payload AS "encryptedPayload", i.status, u.display_name AS patient,
                COALESCE((SELECT SUM(p.amount_cents) FROM clinic_payments p WHERE p.invoice_id=i.id),0)
                  - COALESCE((SELECT SUM(r.amount_cents) FROM clinic_refunds r
                              JOIN clinic_payments p ON p.id=r.payment_id WHERE p.invoice_id=i.id),0)
                  AS "paidCents"
         FROM clinic_invoices i JOIN clinic_users u ON u.id = i.patient_user_id
         ORDER BY i.created_at DESC LIMIT 200`
      );
      return {
        invoices: rows.map(({ encryptedPayload, ...invoice }) => ({
          ...invoice,
          invoiceNumber: invoice.invoiceNumber
            || (encryptedPayload ? security.decrypt(encryptedPayload).invoiceNumber : null)
        }))
      };
    } catch (error) {
      request.log.error({ err: error }, 'Invoice list could not be loaded');
      return reply.code(503).send({ error: 'Invoices are temporarily unavailable' });
    }
  });

  app.get('/api/v1/therapist/invoices/:id', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT i.id, i.appointment_id AS "appointmentId",
                i.service_description AS service, i.therapist_registration AS "therapistRegistration",
                i.service_date AS "serviceDate", i.amount_cents AS "amountCents",
                i.invoice_number AS "invoiceNumber", i.encrypted_payload AS "encryptedPayload",
                i.currency, i.status, i.created_at AS "createdAt",
                patient.display_name AS patient, patient.email AS "patientEmail",
                patient.phone AS "patientPhone", therapist.display_name AS therapist,
                a.start_at AS "appointmentStartAt", a.duration_minutes AS "durationMinutes"
         FROM clinic_invoices i
         JOIN clinic_users patient ON patient.id = i.patient_user_id
         JOIN clinic_users therapist ON therapist.id = i.therapist_user_id
         JOIN appointments a ON a.id = i.appointment_id
         WHERE i.id = $1`,
        [request.params.id]
      );
      if (!rows.length) return reply.code(404).send({ error: 'Invoice not found' });

      const payments = await app.pg.query(
        `SELECT p.id, p.method, p.amount_cents AS "amountCents",
                p.received_at AS "receivedAt", p.reference,
                r.id AS "receiptId", r.receipt_number AS "receiptNumber",
                r.issued_at AS "receiptIssuedAt"
         FROM clinic_payments p
         LEFT JOIN clinic_receipts r ON r.payment_id = p.id
         WHERE p.invoice_id = $1
         ORDER BY p.received_at, p.id`,
        [request.params.id]
      );
      const refunds = await app.pg.query(
        `SELECT r.id, r.payment_id AS "paymentId", r.amount_cents AS "amountCents",
                r.reason, r.refunded_at AS "refundedAt"
         FROM clinic_refunds r
         JOIN clinic_payments p ON p.id = r.payment_id
         WHERE p.invoice_id = $1
         ORDER BY r.refunded_at, r.id`,
        [request.params.id]
      );
      await audit(app.pg, request.clinicUser.id, 'therapist.invoice.read', 'invoice', request.params.id);
      const { encryptedPayload, ...invoice } = rows[0];
      return {
        invoice: {
          ...invoice,
          invoiceNumber: invoice.invoiceNumber
            || (encryptedPayload ? security.decrypt(encryptedPayload).invoiceNumber : null),
          details: encryptedPayload ? security.decrypt(encryptedPayload) : null
        },
        payments: payments.rows,
        refunds: refunds.rows
      };
    } catch (error) {
      request.log.error({ err: error }, 'Invoice details could not be loaded');
      return reply.code(503).send({ error: 'Invoice details are temporarily unavailable' });
    }
  });

  app.post('/api/v1/therapist/invoices/:id/payments', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['method', 'amountCents', 'receivedAt'],
        additionalProperties: false,
        properties: {
          method: { type: 'string', enum: ['etransfer', 'insurance', 'cash', 'card', 'other'] },
          amountCents: { type: 'integer', minimum: 1, maximum: 100000000 },
          receivedAt: { type: 'string', format: 'date-time' },
          reference: { type: 'string', maxLength: 200 }
        }
      }
    }
  }, async (request, reply) => {
    const client = await app.pg.connect();
    try {
      await client.query('BEGIN');
      const invoice = await client.query(
        `SELECT i.id, i.amount_cents AS total, u.email AS patient_email
         FROM clinic_invoices i JOIN clinic_users u ON u.id = i.patient_user_id
         WHERE i.id = $1 AND i.status != 'void' FOR UPDATE OF i`,
        [request.params.id]
      );
      if (!invoice.rows.length) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Invoice not found' });
      }
      const totals = await client.query(
        `SELECT
           (SELECT COALESCE(SUM(amount_cents),0) FROM clinic_payments WHERE invoice_id = $1) AS received,
           (SELECT COALESCE(SUM(r.amount_cents),0) FROM clinic_refunds r
            JOIN clinic_payments p ON p.id = r.payment_id WHERE p.invoice_id = $1) AS refunded`,
        [request.params.id]
      );
      const outstanding = Number(invoice.rows[0].total)
        - Number(totals.rows[0].received) + Number(totals.rows[0].refunded);
      if (request.body.amountCents > outstanding) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Payment exceeds the outstanding balance' });
      }
      const paymentId = randomUUID();
      const receiptNumber = `EG-${new Date().getUTCFullYear()}-${paymentId.slice(0, 8).toUpperCase()}`;
      await client.query(
        `INSERT INTO clinic_payments (id, invoice_id, recorded_by, method, amount_cents, received_at, reference)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          paymentId, request.params.id, request.clinicUser.id, request.body.method,
          request.body.amountCents, request.body.receivedAt, request.body.reference?.trim() || null
        ]
      );
      const receiptId = randomUUID();
      await client.query(
        `INSERT INTO clinic_receipts (id, invoice_id, payment_id, issued_by, receipt_number)
         VALUES ($1, $2, $3, $4, $5)`,
        [receiptId, request.params.id, paymentId, request.clinicUser.id, receiptNumber]
      );
      const newBalance = outstanding - request.body.amountCents;
      await persistReceiptSnapshot(client, receiptId, security, newBalance);
      if (newBalance === 0) {
        await client.query("UPDATE clinic_invoices SET status = 'paid' WHERE id = $1", [request.params.id]);
      }
      await audit(client, request.clinicUser.id, 'therapist.payment.record', 'payment', paymentId);
      await client.query(
        'INSERT INTO clinic_audit_log (actor_user_id, action, resource_type, resource_id) VALUES ($1, $2, $3, $4)',
        [request.clinicUser.id, 'therapist.receipt.issue', 'receipt', receiptId]
      );
      await client.query('COMMIT');
      const notificationStatus = await notifyOne(
        app,
        invoice.rows[0].patient_email,
        'A payment was recorded for your ErinGlen Wellness account. Sign in to your patient portal to view your receipt.'
      );
      return reply.code(201).send({
        paymentId, receiptId, receiptNumber, balanceCents: newBalance, notificationStatus
      });
    } catch (error) {
      await rollback(client, request.log);
      request.log.error({ err: error }, 'Payment could not be recorded');
      return reply.code(503).send({ error: 'Payment is temporarily unavailable' });
    } finally {
      client.release();
    }
  });

  app.post('/api/v1/therapist/payments/:id/refunds', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['amountCents', 'reason', 'refundedAt'],
        additionalProperties: false,
        properties: {
          amountCents: { type: 'integer', minimum: 1, maximum: 100000000 },
          reason: { type: 'string', minLength: 5, maxLength: 500 },
          refundedAt: { type: 'string', format: 'date-time' }
        }
      }
    }
  }, async (request, reply) => {
    const client = await app.pg.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT p.id, p.invoice_id, p.amount_cents, i.patient_user_id, patient.email,
                (SELECT COALESCE(SUM(r.amount_cents),0)
                 FROM clinic_refunds r WHERE r.payment_id = p.id) AS refunded
         FROM clinic_payments p JOIN clinic_invoices i ON i.id = p.invoice_id
         JOIN clinic_users patient ON patient.id = i.patient_user_id
         WHERE p.id = $1 FOR UPDATE OF p, i`,
        [request.params.id]
      );
      if (!rows.length
        || request.body.amountCents > Number(rows[0].amount_cents) - Number(rows[0].refunded)) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Refund exceeds the remaining payment amount' });
      }
      const id = randomUUID();
      await client.query(
        `INSERT INTO clinic_refunds (id, payment_id, recorded_by, amount_cents, reason, refunded_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, request.params.id, request.clinicUser.id, request.body.amountCents, request.body.reason.trim(), request.body.refundedAt]
      );
      await client.query(
        `UPDATE clinic_invoices SET status = 'open' WHERE id = $1 AND status = 'paid'`,
        [rows[0].invoice_id]
      );
      await audit(client, request.clinicUser.id, 'therapist.payment.refund', 'refund', id);
      await client.query('COMMIT');
      const notificationStatus = await notifyOne(
        app, rows[0].email,
        'A payment adjustment was recorded for your ErinGlen Wellness account. Sign in to your patient portal for details.'
      );
      return reply.code(201).send({ refundId: id, notificationStatus });
    } catch (error) {
      await rollback(client, request.log);
      request.log.error({ err: error }, 'Refund could not be recorded');
      return reply.code(503).send({ error: 'Refund is temporarily unavailable' });
    } finally {
      client.release();
    }
  });

  app.get('/api/v1/patient/receipts', {
    preHandler: requireRole(app, ['patient'], config)
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT r.id, r.receipt_number AS "receiptNumber", r.issued_at AS "issuedAt",
                i.service_description AS service, i.service_date AS "serviceDate",
                p.amount_cents AS "amountCents", p.method
         FROM clinic_receipts r JOIN clinic_invoices i ON i.id = r.invoice_id
         JOIN clinic_payments p ON p.id = r.payment_id
         WHERE i.patient_user_id = $1 ORDER BY r.issued_at DESC`,
        [request.clinicUser.id]
      );
      await audit(app.pg, request.clinicUser.id, 'patient.receipts.read', 'receipt', null);
      return { receipts: rows };
    } catch (error) {
      request.log.error({ err: error }, 'Patient receipts could not be loaded');
      return reply.code(503).send({ error: 'Receipts are temporarily unavailable' });
    }
  });

  app.get('/api/v1/receipts/:id', {
    preHandler: requireUser(app, config),
    schema: { params: uuidParams }
  }, async (request, reply) => {
    if (!config.clinicalFeaturesEnabled) {
      return reply.code(503).send({ error: 'Patient and clinical portals are not enabled' });
    }
    try {
      const { rows } = await app.pg.query(
        `SELECT r.encrypted_template_payload AS "encryptedTemplatePayload",
          r.template_version AS "templateVersion",
          i.patient_user_id AS "patientUserId"
         FROM clinic_receipts r
         JOIN clinic_invoices i ON i.id = r.invoice_id
         WHERE r.id = $1`,
        [request.params.id]
      );
      const row = rows[0];
      if (!row
        || (request.clinicUser.role === 'patient' && row.patientUserId !== request.clinicUser.id)
        || !['patient', 'therapist', 'admin'].includes(request.clinicUser.role)) {
        return reply.code(404).send({ error: 'Receipt not found' });
      }
      const document = row.encryptedTemplatePayload
        ? security.decrypt(row.encryptedTemplatePayload)
        : await persistReceiptSnapshot(app.pg, request.params.id, security);
      await audit(app.pg, request.clinicUser.id, 'receipt.download', 'receipt', request.params.id);
      return { ...document, templateVersion: Number(row.templateVersion) || 1 };
    } catch (error) {
      request.log.error({ err: error }, 'Receipt details could not be loaded');
      return reply.code(503).send({ error: 'Receipt is temporarily unavailable' });
    }
  });

  app.get('/api/v1/receipts/:id.pdf', { preHandler: requireUser(app, config), schema: { params: uuidParams } },
    async (request, reply) => {
      if (!config.clinicalFeaturesEnabled) {
        return reply.code(503).send({ error: 'Patient and clinical portals are not enabled' });
      }
      try {
        const { rows } = await app.pg.query(
            `SELECT r.id, i.patient_user_id AS "patientUserId"
             FROM clinic_receipts r JOIN clinic_invoices i ON i.id = r.invoice_id
             WHERE r.id = $1`,
          [request.params.id]
        );
        const receipt = rows[0];
        if (!receipt || (request.clinicUser.role === 'patient' && receipt.patientUserId !== request.clinicUser.id)
          || !['patient', 'therapist', 'admin'].includes(request.clinicUser.role)) {
          return reply.code(404).send({ error: 'Receipt not found' });
        }
        await audit(app.pg, request.clinicUser.id, 'receipt.download', 'receipt', receipt.id);
        return reply.redirect(
          `${config.frontendOrigin}/invoice.html?receiptId=${encodeURIComponent(receipt.id)}`
        );
      } catch (error) {
        request.log.error({ err: error }, 'Receipt PDF could not be generated');
        return reply.code(503).send({ error: 'Receipt is temporarily unavailable' });
      }
    });

}

async function createLoginToken(database, userId) {
  const token = newToken();
  await database.query(
    `INSERT INTO clinic_login_tokens (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + interval '15 minutes')`,
    [hashToken(token), userId]
  );
  return token;
}

async function sendLoginLink(security, config, email, token, page, logger) {
  const link = `${config.frontendOrigin}/${page}#verify=${encodeURIComponent(token)}`;
  try {
    await security.sendMail({
      to: email,
      subject: 'Your ErinGlen Wellness sign-in link',
      text: `Use this link within 15 minutes to access your ErinGlen Wellness account:\n\n${link}\n\nIf you did not request this, you can ignore this message.`
    });
    logger.info('A clinic account sign-in link was sent');
    return 'sent';
  } catch (error) {
    logger.error({ err: error }, 'Clinic sign-in notification could not be delivered');
    return 'failed';
  }
}

function requireUser(app, config) {
  return async (request, reply) => {
    const cookies = parseCookies(request.headers.cookie || '');
    const token = cookies[SESSION_COOKIE];
    if (!token) return reply.code(401).send({ error: 'Sign in is required' });
    const tokenHash = hashToken(token);
    const { rows } = await app.pg.query(
      `SELECT u.id, u.email, u.display_name AS "displayName", u.phone, u.role,
              u.registration_number AS "registrationNumber", u.email_verified_at AS "emailVerifiedAt"
       FROM clinic_sessions s JOIN clinic_users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active = true`,
      [tokenHash]
    );
    if (!rows.length) {
      reply.header('Set-Cookie', clearSessionCookie(config));
      return reply.code(401).send({ error: 'Sign in is required' });
    }
    request.clinicUser = rows[0];
    request.clinicSessionHash = tokenHash;
  };
}

function requireRole(app, roles, config) {
  const authenticate = requireUser(app, config);
  return async (request, reply) => {
    if (!config.clinicalFeaturesEnabled) {
      return reply.code(503).send({ error: 'Patient and clinical portals are not enabled' });
    }
    await authenticate(request, reply);
    if (reply.sent) return;
    if (!roles.includes(request.clinicUser.role)) {
      return reply.code(403).send({ error: 'This account does not have access to this resource' });
    }
  };
}

function sessionCookie(token, config) {
  const secure = config.isProduction ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure}`;
}

function clearSessionCookie(config) {
  const secure = config.isProduction ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
}

function parseCookies(header) {
  return Object.fromEntries(header.split(';').map(part => {
    const [name, ...value] = part.trim().split('=');
    return [name, value.join('=')];
  }).filter(([name]) => name));
}

function safeUser(user) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    registrationNumber: user.registrationNumber || null
  };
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
    return results.every(sent => sent) ? 'sent' : 'failed';
  } catch (error) {
    app.log.error({ err: error }, 'Therapist notification could not be delivered');
    return 'failed';
  }
}

async function notifyOne(app, email, text) {
  if (!email) return 'no_recipient';
  try {
    await app.clinicSecurity.sendMail({
      to: email,
      subject: 'ErinGlen Wellness update',
      text
    });
    return true;
  } catch (error) {
    app.log.error({ err: error }, 'Clinic notification could not be delivered');
    return false;
  }
}

async function loadUser(database, id) {
  const { rows } = await database.query(
    `SELECT id, email, display_name AS "displayName", role,
            registration_number AS "registrationNumber"
     FROM clinic_users WHERE id = $1`,
    [id]
  );
  return safeUser(rows[0]);
}

async function patientAppointment(database, userId, appointmentId) {
  const { rows } = await database.query(
    'SELECT id, status FROM appointments WHERE id = $1 AND patient_user_id = $2',
    [appointmentId, userId]
  );
  return rows[0] || null;
}

async function audit(database, userId, action, resourceType, resourceId) {
  await database.query(
    `INSERT INTO clinic_audit_log (actor_user_id, action, resource_type, resource_id)
     VALUES ($1, $2, $3, $4)`,
    [userId, action, resourceType, resourceId]
  );
}

async function rollback(client, logger) {
  try {
    await client.query('ROLLBACK');
  } catch (error) {
    logger.error({ err: error }, 'Database transaction rollback failed');
  }
}

function validDateOnly(value) {
  if (!value || typeof value !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.valueOf()) ? null : value;
}

function textValue(value, maxLength = 1000) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.slice(0, maxLength) : null;
}

async function persistNormalizedIntake(client, patient, appointmentId, intakeId, answers, signedAt) {
  await client.query(
    `INSERT INTO patient_profiles
      (patient_user_id, date_of_birth, occupation, referral, street_address, unit, city, province, postal_code, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (patient_user_id) DO UPDATE SET
      date_of_birth = COALESCE(EXCLUDED.date_of_birth, patient_profiles.date_of_birth),
      occupation = COALESCE(EXCLUDED.occupation, patient_profiles.occupation),
      referral = COALESCE(EXCLUDED.referral, patient_profiles.referral),
      street_address = COALESCE(EXCLUDED.street_address, patient_profiles.street_address),
      unit = COALESCE(EXCLUDED.unit, patient_profiles.unit),
      city = COALESCE(EXCLUDED.city, patient_profiles.city),
      province = COALESCE(EXCLUDED.province, patient_profiles.province),
      postal_code = COALESCE(EXCLUDED.postal_code, patient_profiles.postal_code),
      updated_at = now()`,
    [patient.id, validDateOnly(answers.dob), textValue(answers.occupation), textValue(answers.referral),
      textValue(answers.addrStreet), textValue(answers.addrUnit), textValue(answers.addrCity),
      textValue(answers.addrProv), textValue(answers.addrPostal)]
  );

  const contactTypes = [
    ['email', patient.email, true],
    ['home_phone', answers.phoneHome, false],
    ['cell_phone', answers.phoneCell, false],
    ['work_phone', answers.phoneWork, false]
  ];
  for (const [contactType, value, isPrimary] of contactTypes) {
    const contact = textValue(value, 120);
    if (contact) {
      await client.query(
        `INSERT INTO patient_contacts (id, patient_user_id, intake_id, contact_type, value, is_primary)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), patient.id, intakeId, contactType, contact, isPrimary]
      );
    }
  }

  await client.query(
    `INSERT INTO patient_healthcare_contacts
      (id, patient_user_id, intake_id, full_name, phone, street_address, unit, city, province, postal_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [randomUUID(), patient.id, intakeId, textValue(answers.docName, 120), textValue(answers.docPhone, 30),
      textValue(answers.docStreet), textValue(answers.docUnit), textValue(answers.docCity),
      textValue(answers.docProv), textValue(answers.docPostal)]
  );

  const insurancePlans = [
    ['primary', 'ins1'], ['secondary', 'ins2']
  ];
  for (const [priority, prefix] of insurancePlans) {
    if (priority === 'secondary' && answers.hasSecondaryIns !== true) continue;
    await client.query(
      `INSERT INTO patient_insurance_plans
       (id, patient_user_id, intake_id, priority, company_name, policy_holder_first_name,
        policy_holder_last_name, policy_number, certificate_id, policy_holder_date_of_birth,
        patient_first_name, patient_last_name, relationship, insurance_authorized)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [randomUUID(), patient.id, intakeId, priority,
        textValue(answers[`${prefix}_company`], 120), textValue(answers[`${prefix}_ph_fname`], 120),
        textValue(answers[`${prefix}_ph_lname`], 120), textValue(answers[`${prefix}_policy_num`], 120),
        textValue(answers[`${prefix}_cert_id`], 120), validDateOnly(answers[`${prefix}_dob`]),
        textValue(answers[`${prefix}_patient_fname`], 120), textValue(answers[`${prefix}_patient_lname`], 120),
        textValue(answers[`${prefix}_relationship`], 30), priority === 'primary' && answers.ins_authorization === true]
    );
  }

  for (const [field, table] of [['meds', 'patient_medications'], ['allergies', 'patient_allergies']]) {
    const value = textValue(answers[field], 100000);
    if (!value) continue;
    if (table === 'patient_medications') {
      await client.query(
        `INSERT INTO patient_medications (id, patient_user_id, intake_id, medication_text)
         VALUES ($1, $2, $3, $4)`, [randomUUID(), patient.id, intakeId, value]
      );
    } else {
      await client.query(
        `INSERT INTO patient_allergies (id, patient_user_id, intake_id, allergy_text)
         VALUES ($1, $2, $3, $4)`, [randomUUID(), patient.id, intakeId, value]
      );
    }
  }

  const narrativeConditions = [
    ['narrative', answers.illnesses],
    ['family_history', answers.famHistory],
    ['accident', answers.accidents],
    ['narrative', answers.otherConditions]
  ];
  for (const [source, value] of narrativeConditions) {
    const description = textValue(value, 100000);
    if (description) {
      await client.query(
        `INSERT INTO patient_medical_conditions
         (id, patient_user_id, intake_id, source, description, family_history)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), patient.id, intakeId, source, description, source === 'family_history']
      );
    }
  }

  for (const [key, value] of Object.entries(answers)) {
    if (key.startsWith('c_') && value === true) {
      await client.query(
        `INSERT INTO patient_medical_conditions
         (id, patient_user_id, intake_id, source, code, description)
         VALUES ($1, $2, $3, 'checklist', $4, $4)`,
        [randomUUID(), patient.id, intakeId, key]
      );
    }
  }

  await client.query(
    `INSERT INTO patient_lifestyle_responses
     (id, patient_user_id, intake_id, exercise, water, sleep, eating)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), patient.id, intakeId, answers.ls_exercise || null,
      answers.ls_water || null, answers.ls_sleep || null, answers.ls_eating || null]
  );

  await client.query(
    `INSERT INTO patient_treatment_preferences
     (id, patient_user_id, intake_id, previous_massage, last_massage,
      chiropractor, physiotherapist, naturopath, osteopath, other_practitioner)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [randomUUID(), patient.id, intakeId, answers.prevMassage || null, textValue(answers.lastMassage),
      answers.hcp_chiro === true, answers.hcp_physio === true, answers.hcp_naturo === true,
      answers.hcp_osteo === true, textValue(answers.hcp_other, 500)]
  );

  if (answers.bodyMarks && typeof answers.bodyMarks === 'object') {
    for (const [diagramId, areas] of Object.entries(answers.bodyMarks)) {
      if (!Array.isArray(areas)) continue;
      for (const area of areas) {
        const description = textValue(area, 100);
        if (!description) continue;
        await client.query(
          `INSERT INTO patient_body_markings
           (id, patient_user_id, intake_id, diagram_id, area)
           VALUES ($1, $2, $3, $4, $5)`,
          [randomUUID(), patient.id, intakeId, textValue(diagramId, 20), description]
        );
        await client.query(
          `INSERT INTO patient_medical_conditions
           (id, patient_user_id, intake_id, source, description)
           VALUES ($1, $2, $3, 'body_mark', $4)`,
          [randomUUID(), patient.id, intakeId, `${diagramId}: ${description}`]
        );
      }
    }
  }

  const consentText = [
    'I attest that the information I have provided is true and complete to the best of my knowledge.',
    'I understand the information I have provided on this form is confidential and will not be released without my written consent.',
    'I understand that the therapist can end treatment at any time due to inappropriate behaviour.',
    'I consent to a health assessment / reassessments and therapeutic massage treatment at ErinGlenWellness.',
    'I authorize the therapist to contact my doctor or other health care professional listed above if required for treatment purposes.',
    'I understand that all sessions include a pre-health assessment and change time.',
    'I understand 24 hours notice is required to reschedule all future appointments, or full charges will apply.',
    'I authorize my health file to be transferred to another ErinGlenWellness clinic if I relocate or a new clinic opens closer to my household.'
  ].join('\n');
  await client.query(
    `INSERT INTO patient_consents
     (id, patient_user_id, intake_id, consent_type, consent_version, consent_text_hash, acknowledged, signed_at)
     VALUES ($1, $2, $3, 'health_intake_and_treatment', '1.0', $4, true, $5)`,
    [randomUUID(), patient.id, intakeId, createHash('sha256').update(consentText).digest('hex'), signedAt]
  );

  if (answers.signature?.startsWith('data:image/png;base64,')) {
    await client.query(
      `INSERT INTO patient_signatures
       (id, patient_user_id, intake_id, signature_sha256, signed_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), patient.id, intakeId,
        createHash('sha256').update(answers.signature).digest('hex'), signedAt]
    );
  }
}

async function persistReceiptSnapshot(database, receiptId, security, balanceCents) {
  const { rows } = await database.query(
        `SELECT r.id AS "receiptId", r.receipt_number AS "receiptNumber",
          r.template_version AS "templateVersion",
            r.issued_at AS "issuedAt", i.id AS "invoiceId",
            i.invoice_number AS "invoiceNumber", i.service_description AS service,
            to_char(i.service_date, 'YYYY-MM-DD') AS "serviceDate",
            i.therapist_registration AS "therapistRegistration",
            i.amount_cents AS "invoiceCents", i.currency,
            i.encrypted_payload AS "invoicePayload",
            patient.display_name AS patient, patient.phone AS "patientPhone",
            therapist.display_name AS therapist, a.start_at AS "appointmentStartAt",
            a.duration_minutes AS "durationMinutes",
            p.id AS "paymentId", p.amount_cents AS "amountCents",
            p.method, p.received_at AS "receivedAt", p.reference
     FROM clinic_receipts r
     JOIN clinic_invoices i ON i.id = r.invoice_id
     JOIN clinic_users patient ON patient.id = i.patient_user_id
     JOIN clinic_users therapist ON therapist.id = i.therapist_user_id
     JOIN appointments a ON a.id = i.appointment_id
     JOIN clinic_payments p ON p.id = r.payment_id
     WHERE r.id = $1`,
    [receiptId]
  );
  if (!rows.length) throw new Error('Receipt record could not be found for snapshot');
  const row = rows[0];
  const details = row.invoicePayload ? security.decrypt(row.invoicePayload) : {};
  let remainingBalanceCents = balanceCents;
  if (remainingBalanceCents === undefined) {
    const totals = await database.query(
      `SELECT i.amount_cents
                - COALESCE((SELECT SUM(p.amount_cents) FROM clinic_payments p WHERE p.invoice_id = i.id), 0)
                + COALESCE((SELECT SUM(refund.amount_cents)
                            FROM clinic_refunds refund
                            JOIN clinic_payments p ON p.id = refund.payment_id
                            WHERE p.invoice_id = i.id), 0) AS balance
       FROM clinic_invoices i WHERE i.id = $1`,
      [row.invoiceId]
    );
    remainingBalanceCents = Number(totals.rows[0].balance);
  }
  const document = {
    templateVersion: Number(row.templateVersion) || 1,
    receipt: {
      id: row.receiptId,
      receiptNumber: row.receiptNumber,
      issuedAt: row.issuedAt,
      balanceCents: Number(remainingBalanceCents)
    },
    invoice: {
      id: row.invoiceId,
      invoiceNumber: row.invoiceNumber || details.invoiceNumber || null,
      service: row.service,
      serviceDate: row.serviceDate,
      therapistRegistration: row.therapistRegistration,
      amountCents: Number(row.invoiceCents),
      currency: row.currency,
      patient: row.patient,
      patientPhone: row.patientPhone,
      therapist: row.therapist,
      appointmentStartAt: row.appointmentStartAt,
      durationMinutes: Number(row.durationMinutes),
      details
    },
    payment: {
      id: row.paymentId,
      amountCents: Number(row.amountCents),
      method: row.method,
      receivedAt: row.receivedAt,
      reference: row.reference
    }
  };
  await database.query(
    'UPDATE clinic_receipts SET encrypted_template_payload = $2 WHERE id = $1',
    [receiptId, security.encrypt(document)]
  );
  return document;
}

function patientDocumentStorageFilePath(config, storageKey) {
  const root = resolve(config.patientDocumentStorage || config.clinicalFilesPath || 'clinical-files');
  const filePath = resolve(root, storageKey);
  const relativePath = relative(root, filePath);
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new Error('Patient document path is invalid');
  }
  return filePath;
}

function clinicalFilePath(config, storageKey) {
  const root = resolve(config.clinicalFilesPath || 'clinical-files');
  const filePath = resolve(root, storageKey);
  const relativePath = relative(root, filePath);
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new Error('Clinical file path is invalid');
  }
  return filePath;
}

async function readClinicalPdf(config, security, storageKey, expectedHash) {
  const filePath = storageKey.startsWith('patients/')
    ? patientDocumentStorageFilePath(config, storageKey)
    : clinicalFilePath(config, storageKey);
  const pdf = security.decryptBytes(await readFile(filePath));
  const actualHash = createHash('sha256').update(pdf).digest('hex');
  if (actualHash !== expectedHash) throw new Error('Stored intake PDF integrity check failed');
  return pdf;
}



