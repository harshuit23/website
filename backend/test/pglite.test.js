import assert from 'node:assert/strict';
import test from 'node:test';
import { decryptSecret } from '../src/google-calendar.js';
import { createClinicSecurity, hashToken, newToken } from '../src/clinic-security.js';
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
    logger: true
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

test('calendar free/busy hides public slots and confirmation creates a generic event', async () => {
  const database = await createPGliteDatabase();
  await applyMigrations(database);
  const tokenKey = Buffer.alloc(32, 9);

  const createdEvents = [];
  const calendar = {
    configured: () => true,
    authorizationUrl: state => `https://accounts.google.test/auth?state=${state}`,
    async exchangeCode(code) {
      assert.equal(code, 'fictional-auth-code');
      return { refresh_token: 'fictional-refresh-token' };
    },
    async refreshAccessToken(refreshToken) {
      assert.equal(refreshToken, 'fictional-refresh-token');
      return 'fictional-access-token';
    },
    async listCalendars() {
      return {
        items: [
          { id: 'other-clinic', summary: 'Other Clinic', accessRole: 'reader' },
          { id: 'eringlen-dedicated', summary: 'ErinGlen Appointments', accessRole: 'writer' }
        ]
      };
    },
    async getBusyPeriods(_token, calendarIds) {
      assert.deepEqual(calendarIds, ['other-clinic']);
      return [{
        start: '2030-01-15T15:00:00.000Z',
        end: '2030-01-15T16:00:00.000Z'
      }];
    },
    async createAppointmentEvent(_token, calendarId, appointment) {
      createdEvents.push({ calendarId, appointment });
      return { id: 'fictional-event-id', summary: 'ErinGlen Wellness appointment' };
    },
    async deleteEvent() {
      assert.fail('A committed event should not be removed');
    }
  };
  const app = await buildApp({
    config: {
      frontendOrigin,
      bookingEnabled: true,
      staffApiToken,
      databaseMode: 'pglite',
      googleTokenEncryptionKey: tokenKey
    },
    database,
    googleCalendar: calendar,
    logger: true
  });

  try {
    const staffHeaders = {
      origin: frontendOrigin,
      authorization: `Bearer ${staffApiToken}`
    };
    const connection = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/calendar/connect',
      headers: staffHeaders
    });
    assert.equal(connection.statusCode, 200, connection.body);
    const state = new URL(connection.json().authorizationUrl).searchParams.get('state');
    const callback = await app.inject({
      method: 'GET',
      url: `/api/v1/calendar/oauth/callback?code=fictional-auth-code&state=${encodeURIComponent(state)}`
    });
    assert.equal(callback.statusCode, 200, callback.body);
    const replay = await app.inject({
      method: 'GET',
      url: `/api/v1/calendar/oauth/callback?code=fictional-auth-code&state=${encodeURIComponent(state)}`
    });
    assert.equal(replay.statusCode, 400);

    const selected = await app.inject({
      method: 'PUT',
      url: '/api/v1/staff/calendar',
      headers: { ...staffHeaders, 'content-type': 'application/json' },
      payload: {
        selectedCalendarIds: ['other-clinic'],
        appointmentCalendarId: 'eringlen-dedicated'
      }
    });
    assert.equal(selected.statusCode, 200, selected.body);

    const availability = await app.inject({
      method: 'GET',
      url: '/api/v1/availability?date=2030-01-15&serviceId=swedish-massage&durationMinutes=30',
      headers: { origin: frontendOrigin }
    });
    assert.equal(availability.statusCode, 200);
    assert.equal(availability.json().slots.some(slot => slot.time === '10:00'), false);

    const requested = await app.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { origin: frontendOrigin, 'content-type': 'application/json' },
      payload: {
        name: 'Alex Example',
        email: 'alex@example.invalid',
        phone: '647-555-0100',
        date: '2030-01-15',
        time: '12:00',
        serviceId: 'swedish-massage',
        durationMinutes: 30
      }
    });
    assert.equal(requested.statusCode, 201, requested.body);

    const confirmed = await app.inject({
      method: 'PATCH',
      url: `/api/v1/staff/appointment-requests/${requested.json().requestId}`,
      headers: {
        ...staffHeaders,
        'content-type': 'application/json'
      },
      payload: { status: 'confirmed' }
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    assert.equal(createdEvents.length, 1);
    assert.equal(createdEvents[0].calendarId, 'eringlen-dedicated');
    assert.deepEqual(createdEvents[0].appointment, {
      id: requested.json().requestId,
      startAt: '2030-01-15T17:00:00.000Z',
      endAt: '2030-01-15T17:45:00.000Z'
    });

    const stored = await database.query(
      'SELECT calendar_event_id, refresh_token_encrypted FROM appointments, google_calendar_connection WHERE appointments.id = $1::uuid AND google_calendar_connection.id = true',
      [requested.json().requestId]
    );
    assert.equal(stored.rows[0].calendar_event_id, 'fictional-event-id');
    assert.equal(decryptSecret(stored.rows[0].refresh_token_encrypted, tokenKey), 'fictional-refresh-token');
  } finally {
    await app.close();
    await database.end();
  }
});

test('patient accounts, encrypted forms, signed SOAP, payments, and receipts are role protected', async () => {
  const database = await createPGliteDatabase();
  await applyMigrations(database);
  const encryptionKey = Buffer.alloc(32, 4);
  const config = {
    frontendOrigin,
    bookingEnabled: true,
    staffApiToken,
    databaseMode: 'pglite',
    clinicalFeaturesEnabled: true,
    clinicalDataEncryptionKey: encryptionKey,
    isProduction: false,
    smtpHost: 'mail.test',
    smtpFrom: 'noreply@example.invalid'
  };
  const security = createClinicSecurity(config);
  const sentEmails = [];
  security.sendMail = async message => sentEmails.push(message);
  const app = await buildApp({ config, database, clinicSecurity: security, logger: true });

  try {
    const registration = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: { origin: frontendOrigin, 'content-type': 'application/json' },
      payload: {
        name: 'Alex Example',
        email: 'alex@example.invalid',
        phone: '647-555-0100'
      }
    });
    assert.equal(registration.statusCode, 202, registration.body);
    assert.equal(registration.json().delivery, 'sent');
    const magicToken = new URL(sentEmails[0].text.match(/https:\/\/\S+/)[0]).hash.slice('#verify='.length);

    const verified = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify',
      headers: { origin: frontendOrigin, 'content-type': 'application/json' },
      payload: { token: magicToken }
    });
    assert.equal(verified.statusCode, 200, verified.body);
    assert.equal(verified.json().user.role, 'patient');
    const patientCookie = verified.headers['set-cookie'].split(';')[0];

    const therapistId = 'c0c8b706-7470-4b6c-94d4-bf1b1b019d84';
    const therapistToken = newToken();
    await database.query(
      `INSERT INTO clinic_users (id, email, display_name, role, email_verified_at, registration_number)
       VALUES ($1, $2, $3, 'therapist', now(), $4)`,
      [therapistId, 'rmt@example.invalid', 'Taylor Therapist', '12345']
    );
    await database.query(
      `INSERT INTO clinic_sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, now() + interval '1 day')`,
      [hashToken(therapistToken), therapistId]
    );
    const therapistCookie = `eringlen_session=${therapistToken}`;

    const booking = await app.inject({
      method: 'POST',
      url: '/api/v1/appointment-requests',
      headers: { origin: frontendOrigin, 'content-type': 'application/json' },
      payload: {
        name: 'Alex Example',
        email: 'alex@example.invalid',
        phone: '647-555-0100',
        date: '2030-01-15',
        time: '12:00',
        serviceId: 'swedish-massage',
        durationMinutes: 30
      }
    });
    assert.equal(booking.statusCode, 201, booking.body);
    const appointmentId = booking.json().requestId;
    const approved = await app.inject({
      method: 'PATCH',
      url: `/api/v1/staff/appointment-requests/${appointmentId}`,
      headers: {
        origin: frontendOrigin,
        cookie: therapistCookie,
        'content-type': 'application/json'
      },
      payload: { status: 'confirmed' }
    });
    assert.equal(approved.statusCode, 200, approved.body);

    const patientSearch = await app.inject({
      method: 'GET',
      url: '/api/v1/therapist/patients?search=Alex',
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(patientSearch.statusCode, 200, patientSearch.body);
    assert.equal(patientSearch.json().patients[0].email, 'alex@example.invalid');
    const patientHistory = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/patients/${patientSearch.json().patients[0].id}/appointments`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(patientHistory.statusCode, 200, patientHistory.body);
    assert.equal(patientHistory.json().appointments[0].id, appointmentId);
    const patientDeniedSearch = await app.inject({
      method: 'GET',
      url: '/api/v1/therapist/patients?search=Alex',
      headers: { origin: frontendOrigin, cookie: patientCookie }
    });
    assert.equal(patientDeniedSearch.statusCode, 403);
    const emptySoap = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(emptySoap.statusCode, 200);
    assert.equal(emptySoap.json().note, null);
    const confirmedAppointmentDraft = await app.inject({
      method: 'PUT',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: {
        mode: 'quick',
        subjective: 'Fictional note added while appointment is confirmed',
        objective: '',
        assessment: '',
        plan: ''
      }
    });
    assert.equal(confirmedAppointmentDraft.statusCode, 201, confirmedAppointmentDraft.body);
    assert.equal(confirmedAppointmentDraft.json().version, 1);
    const soapHistory = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/patients/${patientSearch.json().patients[0].id}/soap-notes`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(soapHistory.statusCode, 200, soapHistory.body);
    assert.equal(soapHistory.json().notes[0].subjective, 'Fictional note added while appointment is confirmed');
    const patientSoapHistoryDenied = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/patients/${patientSearch.json().patients[0].id}/soap-notes`,
      headers: { origin: frontendOrigin, cookie: patientCookie }
    });
    assert.equal(patientSoapHistoryDenied.statusCode, 403);
    const patientId = patientSearch.json().patients[0].id;
    const contactUpdate = await app.inject({
      method: 'PATCH',
      url: `/api/v1/therapist/patients/${patientId}/file`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { displayName: 'Alex Example', phone: '647-555-0111' }
    });
    assert.equal(contactUpdate.statusCode, 200, contactUpdate.body);
    assert.equal(contactUpdate.json().patient.phone, '647-555-0111');
    const memo = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/patients/${patientId}/memos`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { title: 'Fictional reminder', body: 'Fictional memo details' }
    });
    assert.equal(memo.statusCode, 201, memo.body);
    const savedMemo = await database.query(
      'SELECT encrypted_payload FROM clinic_patient_memos WHERE id = $1',
      [memo.json().memoId]
    );
    assert.equal(Buffer.from(savedMemo.rows[0].encrypted_payload).includes(Buffer.from('Fictional memo details')), false);
    const memoList = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/patients/${patientId}/memos`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(memoList.statusCode, 200, memoList.body);
    assert.equal(memoList.json().memos[0].body, 'Fictional memo details');
    const fileContent = Buffer.from('Fictional client file content').toString('base64');
    const uploadedFile = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/patients/${patientId}/files`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { fileName: 'fictional-record.txt', contentType: 'text/plain', contentBase64: fileContent }
    });
    assert.equal(uploadedFile.statusCode, 201, uploadedFile.body);
    const storedFile = await database.query(
      'SELECT encrypted_payload FROM clinic_patient_files WHERE id = $1',
      [uploadedFile.json().fileId]
    );
    assert.equal(Buffer.from(storedFile.rows[0].encrypted_payload).includes(Buffer.from('Fictional client file content')), false);
    const downloadFile = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/patients/${patientId}/files/${uploadedFile.json().fileId}`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(downloadFile.statusCode, 200, downloadFile.body);
    assert.equal(Buffer.from(downloadFile.json().contentBase64, 'base64').toString(), 'Fictional client file content');
    const communication = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/patients/${patientId}/communications`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: {
        channel: 'phone', direction: 'outbound', status: 'completed',
        summary: 'Fictional communication entry', occurredAt: '2030-01-15T20:00:00Z',
        appointmentId
      }
    });
    assert.equal(communication.statusCode, 201, communication.body);
    const communicationList = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/patients/${patientId}/communications`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(communicationList.statusCode, 200, communicationList.body);
    assert.equal(communicationList.json().communications[0].summary, 'Fictional communication entry');
    const patientClientFileDenied = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/patients/${patientId}/files`,
      headers: { origin: frontendOrigin, cookie: patientCookie }
    });
    assert.equal(patientClientFileDenied.statusCode, 403);

    const patientAppointments = await app.inject({
      method: 'GET',
      url: '/api/v1/patient/appointments',
      headers: { origin: frontendOrigin, cookie: patientCookie }
    });
    assert.equal(patientAppointments.statusCode, 200);
    assert.equal(patientAppointments.json().appointments[0].id, appointmentId);

    const intake = await app.inject({
      method: 'POST',
      url: `/api/v1/patient/appointments/${appointmentId}/intake`,
      headers: { origin: frontendOrigin, cookie: patientCookie, 'content-type': 'application/json' },
      payload: {
        conditions: ['fictional condition'],
        medications: [],
        allergies: ['fictional allergy'],
        emergencyContact: 'Fictional Contact',
        treatmentPreferences: 'Fictional preferences',
        signatureName: 'Alex Example',
        confirmed: true
      }
    });
    assert.equal(intake.statusCode, 201, intake.body);
    const rawIntake = await database.query(
      'SELECT encrypted_payload FROM patient_intake_records WHERE id = $1',
      [intake.json().intakeId]
    );
    assert.equal(Buffer.from(rawIntake.rows[0].encrypted_payload).includes(Buffer.from('fictional condition')), false);

    const consent = await app.inject({
      method: 'POST',
      url: `/api/v1/patient/appointments/${appointmentId}/consent`,
      headers: { origin: frontendOrigin, cookie: patientCookie, 'content-type': 'application/json' },
      payload: {
        treatmentConsent: 'I consent to this fictional development treatment.',
        signatureName: 'Alex Example',
        confirmed: true
      }
    });
    assert.equal(consent.statusCode, 201, consent.body);
    const clientForms = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/patients/${patientId}/forms`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(clientForms.statusCode, 200, clientForms.body);
    assert.equal(clientForms.json().forms[0].intake.conditions[0], 'fictional condition');
    assert.equal(clientForms.json().forms[0].consent.confirmed, true);

    const completed = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/appointments/${appointmentId}/complete`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(completed.statusCode, 200, completed.body);

    const draft = await app.inject({
      method: 'PUT',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: {
        mode: 'advanced',
        templateId: 'clinical_soap',
        subjective: 'Fictional subjective record',
        objective: 'Fictional objective record',
        treatment: 'Fictional treatment record',
        assessment: 'Fictional assessment',
        plan: 'Fictional plan',
        techniques: ['fictional technique'],
        pressure: 'light',
        areasTreated: ['fictional area'],
        bodyMap: [{ area: 'fictional area', finding: 'fictional finding' }],
        followUp: 'Fictional follow-up'
      }
    });
    assert.equal(draft.statusCode, 200, draft.body);
    assert.equal(draft.json().version, 2);
    const signed = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap/sign`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(signed.statusCode, 200, signed.body);
    const soapVersions = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap/versions`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(soapVersions.statusCode, 200, soapVersions.body);
    assert.deepEqual(soapVersions.json().versions.map(version => [version.version, version.status]), [
      [3, 'signed'], [2, 'draft'], [1, 'draft']
    ]);
    assert.equal(soapVersions.json().versions[1].templateId, 'clinical_soap');
    assert.equal(soapVersions.json().versions[1].treatment, 'Fictional treatment record');
    const patientSoapVersionsDenied = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap/versions`,
      headers: { origin: frontendOrigin, cookie: patientCookie }
    });
    assert.equal(patientSoapVersionsDenied.statusCode, 403);
    const editSigned = await app.inject({
      method: 'PUT',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: {
        mode: 'quick', subjective: '', objective: '', assessment: '', plan: ''
      }
    });
    assert.equal(editSigned.statusCode, 409);
    const invalidAmendment = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap/amendments`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { reason: 'Correcting a fictional note', content: { unsupported: 'not allowed' } }
    });
    assert.equal(invalidAmendment.statusCode, 400);
    const amendment = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap/amendments`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { reason: 'Correcting a fictional note', content: { correction: 'Fictional correction' } }
    });
    assert.equal(amendment.statusCode, 201, amendment.body);
    const amendments = await app.inject({
      method: 'GET',
      url: `/api/v1/therapist/appointments/${appointmentId}/soap/amendments`,
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(amendments.statusCode, 200, amendments.body);
    assert.equal(amendments.json().amendments[0].content.correction, 'Fictional correction');

    const invoice = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/appointments/${appointmentId}/invoice`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { amountCents: 12000, therapistRegistration: '12345' }
    });
    assert.equal(invoice.statusCode, 201, invoice.body);

    const overpayment = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/invoices/${invoice.json().invoiceId}/payments`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { method: 'etransfer', amountCents: 12001, receivedAt: '2030-01-15T20:00:00Z' }
    });
    assert.equal(overpayment.statusCode, 400);
    const payment = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/invoices/${invoice.json().invoiceId}/payments`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { method: 'insurance', amountCents: 12000, receivedAt: '2030-01-15T20:00:00Z' }
    });
    assert.equal(payment.statusCode, 201, payment.body);
    assert.equal(payment.json().balanceCents, 0);

    const refund = await app.inject({
      method: 'POST',
      url: `/api/v1/therapist/payments/${payment.json().paymentId}/refunds`,
      headers: { origin: frontendOrigin, cookie: therapistCookie, 'content-type': 'application/json' },
      payload: { amountCents: 12000, reason: 'Fictional full refund', refundedAt: '2030-01-16T20:00:00Z' }
    });
    assert.equal(refund.statusCode, 201, refund.body);
    const invoiceAfterRefund = await app.inject({
      method: 'GET',
      url: '/api/v1/therapist/invoices',
      headers: { origin: frontendOrigin, cookie: therapistCookie }
    });
    assert.equal(invoiceAfterRefund.json().invoices[0].status, 'open');
    assert.equal(Number(invoiceAfterRefund.json().invoices[0].paidCents), 0);

    const receipt = await app.inject({
      method: 'GET',
      url: `/api/v1/receipts/${payment.json().receiptId}.pdf`,
      headers: { origin: frontendOrigin, cookie: patientCookie }
    });
    assert.equal(receipt.statusCode, 200);
    assert.equal(receipt.headers['content-type'], 'application/pdf');
    assert.ok(receipt.rawPayload.length > 1000);

    const denied = await app.inject({
      method: 'GET',
      url: '/api/v1/therapist/dashboard',
      headers: { origin: frontendOrigin, cookie: patientCookie }
    });
    assert.equal(denied.statusCode, 403);
    assert.ok(sentEmails.some(email => email.subject.includes('appointment update')));
  } finally {
    await app.close();
    await database.end();
  }
});
