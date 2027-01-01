import assert from 'node:assert/strict';
import test from 'node:test';
import { createClinicSecurity, hashToken, newToken } from '../src/clinic-security.js';
import { seedDevelopmentData } from '../src/development-seed.js';
import { createPGliteDatabase } from '../src/pglite-database.js';
import { applyMigrations, buildApp } from '../src/server.js';

const frontendOrigin = 'https://eringlenwellness.ca';
const staffApiToken = 'local-only-development-token-long-enough';

test('test mode seeds 100 fictional clients and usable records for every therapist portal feature', async () => {
  const database = await createPGliteDatabase();
  await applyMigrations(database);
  const encryptionKey = Buffer.alloc(32, 7);
  const security = createClinicSecurity({ clinicalDataEncryptionKey: encryptionKey });
  const config = {
    frontendOrigin,
    bookingEnabled: false,
    staffApiToken,
    databaseMode: 'pglite',
    clinicalFeaturesEnabled: true,
    clinicalDataEncryptionKey: encryptionKey,
    isProduction: false
  };

  try {
    await seedDevelopmentData(database, security);
    const counts = await database.query(`
      SELECT
        (SELECT COUNT(*) FROM clinic_users WHERE role = 'patient')::integer AS patients,
        (SELECT COUNT(*) FROM appointments)::integer AS appointments,
        (SELECT COUNT(*) FROM patient_intake_records)::integer AS intakes,
        (SELECT COUNT(*) FROM treatment_consents)::integer AS consents,
        (SELECT COUNT(*) FROM soap_notes)::integer AS soap_notes,
        (SELECT COUNT(*) FROM soap_note_versions)::integer AS soap_versions,
        (SELECT COUNT(*) FROM clinic_invoices)::integer AS invoices,
        (SELECT COUNT(*) FROM clinic_payments)::integer AS payments,
        (SELECT COUNT(*) FROM clinic_receipts)::integer AS receipts,
        (SELECT COUNT(*) FROM clinic_receipts WHERE encrypted_template_payload IS NOT NULL)::integer AS receipt_snapshots,
        (SELECT COUNT(*) FROM clinic_patient_memos)::integer AS memos,
        (SELECT COUNT(*) FROM clinic_patient_files)::integer AS files,
        (SELECT COUNT(*) FROM clinic_patient_communications)::integer AS communications
    `);
    assert.deepEqual(counts.rows[0], {
      patients: 100,
      appointments: 200,
      intakes: 200,
      consents: 200,
      soap_notes: 200,
      soap_versions: 200,
      invoices: 100,
      payments: 90,
      receipts: 90,
      receipt_snapshots: 90,
      memos: 100,
      files: 100,
      communications: 100
    });

    const therapistToken = newToken();
    const therapistId = 'd3a00000-0000-4000-8000-000000000999';
    await database.query(
      `INSERT INTO clinic_sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, now() + interval '1 day')`,
      [hashToken(therapistToken), therapistId]
    );
    const app = await buildApp({ config, database, clinicSecurity: security, logger: false });
    try {
      const headers = { origin: frontendOrigin, cookie: `eringlen_session=${therapistToken}` };
      const patients = await app.inject({
        method: 'GET', url: '/api/v1/therapist/patients', headers
      });
      assert.equal(patients.statusCode, 200, patients.body);
      assert.equal(patients.json().patients.length, 100);
      const intakeTestPatient = patients.json().patients.find(patient => patient.email === 'patient@example.invalid');
      const patientForms = await app.inject({
        method: 'GET',
        url: `/api/v1/therapist/patients/${intakeTestPatient.id}/forms`,
        headers
      });
      assert.equal(patientForms.statusCode, 200, patientForms.body);
      const fullIntake = patientForms.json().forms.find(form => form.intake)?.intake;
      assert.equal(fullIntake.answers.ins1_company, 'Fictional Benefit Plan');
      assert.equal(fullIntake.answers.c_hbp, true);
      assert.equal(fullIntake.answers.markedAreas, 'Neck, Upper Back');
      const appointments = await app.inject({
        method: 'GET', url: '/api/v1/therapist/dashboard', headers
      });
      assert.equal(appointments.statusCode, 200, appointments.body);
      assert.equal(appointments.json().appointments.length, 200);
      assert.ok(appointments.json().appointments.some(appointment =>
        appointment.status === 'completed' && appointment.invoiceStatus === 'paid'));
      assert.ok(appointments.json().appointments.some(appointment =>
        appointment.status === 'completed' && appointment.invoiceStatus === 'open'));
      assert.equal(
        appointments.json().appointments.find(appointment => appointment.status === 'confirmed').invoiceStatus,
        null
      );
      const invoices = await app.inject({
        method: 'GET', url: '/api/v1/therapist/invoices', headers
      });
      assert.equal(invoices.statusCode, 200, invoices.body);
      assert.equal(invoices.json().invoices.length, 100);
      const unpaidInvoices = invoices.json().invoices.filter(invoice =>
        invoice.status === 'open' && Number(invoice.paidCents) === 0);
      assert.equal(unpaidInvoices.length, 10);
      const testInvoice = unpaidInvoices[0];
      const recordedPayment = await app.inject({
        method: 'POST',
        url: `/api/v1/therapist/invoices/${testInvoice.id}/payments`,
        headers: { ...headers, 'content-type': 'application/json' },
        payload: {
          method: 'etransfer',
          amountCents: Number(testInvoice.amountCents),
          receivedAt: new Date().toISOString()
        }
      });
      assert.equal(recordedPayment.statusCode, 201, recordedPayment.body);
      assert.equal(recordedPayment.json().balanceCents, 0);
      const paidInvoice = await app.inject({
        method: 'GET',
        url: `/api/v1/therapist/invoices/${testInvoice.id}`,
        headers
      });
      assert.equal(paidInvoice.statusCode, 200, paidInvoice.body);
      assert.equal(paidInvoice.json().invoice.status, 'paid');
      assert.equal(paidInvoice.json().payments.length, 1);
      assert.ok(paidInvoice.json().payments[0].receiptNumber);
      const receiptDocument = await app.inject({
        method: 'GET',
        url: `/api/v1/receipts/${recordedPayment.json().receiptId}`,
        headers
      });
      assert.equal(receiptDocument.statusCode, 200, receiptDocument.body);
      assert.equal(receiptDocument.json().invoice.patient, testInvoice.patient);
      assert.equal(receiptDocument.json().payment.amountCents, Number(testInvoice.amountCents));
      assert.equal(receiptDocument.json().receipt.balanceCents, 0);
      const firstPatient = patients.json().patients.find(patient => patient.email === 'patient@example.invalid');
      const clientFile = await app.inject({
        method: 'GET',
        url: `/api/v1/therapist/patients/${firstPatient.id}/soap-notes`,
        headers
      });
      assert.equal(clientFile.statusCode, 200, clientFile.body);
      assert.equal(clientFile.json().notes.length, 2);
      assert.ok(clientFile.json().notes.some(note => note.status === 'signed'));
      assert.ok(clientFile.json().notes.some(note => note.status === 'draft'));
    } finally {
      await app.close();
    }

    await seedDevelopmentData(database, security);
    const repeatCounts = await database.query(
      `SELECT COUNT(*)::integer AS patients FROM clinic_users WHERE role = 'patient'`
    );
    assert.equal(repeatCounts.rows[0].patients, 100);
  } finally {
    await database.end();
  }
});
