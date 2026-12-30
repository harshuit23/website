import { randomUUID } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { hashToken, newToken } from './clinic-security.js';

const SESSION_COOKIE = 'eringlen_session';
const SESSION_DAYS = 7;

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
    preHandler: requireRole(app, ['therapist', 'admin'], config)
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `SELECT a.id, a.client_name AS "patientName", a.client_email AS "patientEmail",
                a.client_phone AS "patientPhone", a.status, s.name AS service,
                a.duration_minutes AS "durationMinutes",
                to_char(a.start_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS "startAt",
                a.patient_user_id AS "patientUserId",
                EXISTS (SELECT 1 FROM patient_intake_records i WHERE i.appointment_id = a.id) AS "intakeComplete",
                EXISTS (SELECT 1 FROM treatment_consents c WHERE c.appointment_id = a.id) AS "consentComplete",
                EXISTS (SELECT 1 FROM soap_notes n WHERE n.appointment_id = a.id) AS "noteExists"
         FROM appointments a JOIN services s ON s.id = a.service_id
         WHERE a.start_at >= now() - interval '90 days'
         ORDER BY a.start_at LIMIT 200`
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
        required: ['search'],
        additionalProperties: false,
        properties: { search: { type: 'string', minLength: 2, maxLength: 100 } }
      }
    }
  }, async (request, reply) => {
    const search = request.query.search.trim();
    if (search.length < 2) {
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
           AND (
             position(lower($1) in lower(u.display_name)) > 0
             OR position(lower($1) in lower(u.email)) > 0
             OR position(lower($1) in lower(COALESCE(u.phone, ''))) > 0
           )
         GROUP BY u.id
         ORDER BY u.display_name
         LIMIT 50`,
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
          submittedAt: rows[0].submittedAt,
          ...security.decrypt(rows[0].payload)
        }
      };
    } catch (error) {
      request.log.error({ err: error }, 'Therapist could not read intake record');
      return reply.code(503).send({ error: 'Intake record is temporarily unavailable' });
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

  app.post('/api/v1/therapist/appointments/:id/invoice', {
    preHandler: requireRole(app, ['therapist', 'admin'], config),
    schema: {
      params: uuidParams,
      body: {
        type: 'object',
        required: ['amountCents', 'therapistRegistration'],
        additionalProperties: false,
        properties: {
          amountCents: { type: 'integer', minimum: 1, maximum: 100000000 },
          therapistRegistration: { type: 'string', minLength: 1, maxLength: 100 }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const { rows } = await app.pg.query(
        `INSERT INTO clinic_invoices
         (id, appointment_id, patient_user_id, therapist_user_id, service_description,
          therapist_registration, service_date, amount_cents)
         SELECT $1, a.id, a.patient_user_id, $2, s.name, $3, a.start_at::date, $4
         FROM appointments a JOIN services s ON s.id = a.service_id
         WHERE a.id = $5 AND a.status = 'completed' AND a.patient_user_id IS NOT NULL
         ON CONFLICT (appointment_id) DO NOTHING
         RETURNING id`,
        [
          randomUUID(), request.clinicUser.id, request.body.therapistRegistration.trim(),
          request.body.amountCents, request.params.id
        ]
      );
      if (!rows.length) return reply.code(409).send({ error: 'A billable appointment was not found or was already invoiced' });
      await audit(app.pg, request.clinicUser.id, 'therapist.invoice.create', 'invoice', rows[0].id);
      return reply.code(201).send({ invoiceId: rows[0].id });
    } catch (error) {
      request.log.error({ err: error }, 'Invoice could not be created');
      return reply.code(503).send({ error: 'Invoice is temporarily unavailable' });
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
                i.amount_cents AS "amountCents", i.status, u.display_name AS patient,
                COALESCE((SELECT SUM(p.amount_cents) FROM clinic_payments p WHERE p.invoice_id=i.id),0)
                  - COALESCE((SELECT SUM(r.amount_cents) FROM clinic_refunds r
                              JOIN clinic_payments p ON p.id=r.payment_id WHERE p.invoice_id=i.id),0)
                  AS "paidCents"
         FROM clinic_invoices i JOIN clinic_users u ON u.id = i.patient_user_id
         ORDER BY i.created_at DESC LIMIT 200`
      );
      return { invoices: rows };
    } catch (error) {
      request.log.error({ err: error }, 'Invoice list could not be loaded');
      return reply.code(503).send({ error: 'Invoices are temporarily unavailable' });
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

  app.get('/api/v1/receipts/:id.pdf', { preHandler: requireUser(app, config), schema: { params: uuidParams } },
    async (request, reply) => {
      if (!config.clinicalFeaturesEnabled) {
        return reply.code(503).send({ error: 'Patient and clinical portals are not enabled' });
      }
      try {
        const { rows } = await app.pg.query(
          `SELECT r.id, r.receipt_number AS "receiptNumber", r.issued_at AS "issuedAt",
                  i.service_description AS service, i.service_date AS "serviceDate",
                  i.therapist_registration AS "therapistRegistration", i.amount_cents AS "invoiceCents",
                  i.patient_user_id AS "patientUserId", patient.display_name AS "patientName",
                  therapist.display_name AS "therapistName", p.amount_cents AS "amountCents",
                  p.method, p.received_at AS "receivedAt"
           FROM clinic_receipts r JOIN clinic_invoices i ON i.id = r.invoice_id
           JOIN clinic_users patient ON patient.id = i.patient_user_id
           JOIN clinic_users therapist ON therapist.id = i.therapist_user_id
           JOIN clinic_payments p ON p.id = r.payment_id WHERE r.id = $1`,
          [request.params.id]
        );
        const receipt = rows[0];
        if (!receipt || (request.clinicUser.role === 'patient' && receipt.patientUserId !== request.clinicUser.id)
          || !['patient', 'therapist', 'admin'].includes(request.clinicUser.role)) {
          return reply.code(404).send({ error: 'Receipt not found' });
        }
        await audit(app.pg, request.clinicUser.id, 'receipt.download', 'receipt', receipt.id);
        const pdf = await buildReceiptPdf(receipt);
        reply.header('Content-Type', 'application/pdf');
        reply.header('Content-Disposition', `attachment; filename="${receipt.receiptNumber}.pdf"`);
        return reply.send(pdf);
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

async function buildReceiptPdf(receipt) {
  const document = new PDFDocument({ size: 'LETTER', margin: 54, compress: true, info: { Title: 'ErinGlen Wellness Receipt' } });
  const chunks = [];
  document.on('data', chunk => chunks.push(chunk));
  const finished = new Promise((resolve, reject) => {
    document.on('end', resolve);
    document.on('error', reject);
  });
  document.fontSize(22).fillColor('#2d5a3d').text('ErinGlen Wellness', { align: 'center' });
  document.moveDown().fontSize(18).fillColor('#333333').text('Treatment Receipt', { align: 'center' });
  document.moveDown(2).fontSize(11);
  document.text(`Receipt number: ${receipt.receiptNumber}`);
  document.text(`Issued: ${new Date(receipt.issuedAt).toLocaleString('en-CA', { timeZone: 'America/Toronto' })}`);
  document.text(`Patient: ${receipt.patientName}`);
  document.text(`Therapist: ${receipt.therapistName}`);
  document.text(`Registration: ${receipt.therapistRegistration}`);
  document.text(`Treatment: ${receipt.service}`);
  document.text(`Date of service: ${new Date(receipt.serviceDate).toLocaleDateString('en-CA', { timeZone: 'UTC' })}`);
  document.text(`Payment received: $${(receipt.amountCents / 100).toFixed(2)} CAD`);
  document.text(`Payment method: ${receipt.method}`);
  document.text(`Payment date: ${new Date(receipt.receivedAt).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' })}`);
  document.moveDown().fontSize(9).fillColor('#666666')
    .text('This receipt records the payment amount received for the treatment described above.');
  document.end();
  await finished;
  return Buffer.concat(chunks);
}
