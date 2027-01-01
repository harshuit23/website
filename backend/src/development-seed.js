const CLIENT_COUNT = 100;
const THERAPIST_ID = seededId(999);
const SERVICE_IDS = [
  'swedish-massage',
  'lymphatic-drainage-massage',
  'hot-stone-therapy',
  'cupping-therapy'
];

export async function seedDevelopmentData(database, security) {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    const patients = Array.from({ length: CLIENT_COUNT }, (_, index) => {
      const number = index + 1;
      return {
        id: seededId(number),
        email: number === 1 ? 'patient@example.invalid' : `demo.client.${String(number).padStart(3, '0')}@example.invalid`,
        name: number === 1 ? 'Alex Example' : `Demo Client ${String(number).padStart(3, '0')}`,
        phone: `647-555-${String(1000 + number).padStart(4, '0')}`
      };
    });

    await bulkInsert(client, 'clinic_users',
      ['id', 'email', 'display_name', 'phone', 'role', 'active', 'email_verified_at'],
      patients.map(patient => [
        patient.id, patient.email, patient.name, patient.phone, 'patient', true, new Date().toISOString()
      ]),
      'ON CONFLICT (email) DO NOTHING'
    );
    await client.query(
      `INSERT INTO clinic_users (id, email, display_name, role, active, email_verified_at)
       VALUES ($1, 'therapist@example.invalid', 'Taylor Example', 'therapist', true, now())
       ON CONFLICT (email) DO NOTHING`,
      [THERAPIST_ID]
    );

    const appointments = [];
    for (let index = 0; index < patients.length; index += 1) {
      const patient = patients[index];
      const serviceId = SERVICE_IDS[index % SERVICE_IDS.length];
      const completedStart = torontoTimestamp(Date.now() - (index + 1) * 12 * 60 * 60 * 1000);
      const confirmedStart = torontoTimestamp(Date.now() + (index + 1) * 12 * 60 * 60 * 1000);
      appointments.push({
        id: seededId(2000 + index),
        patient,
        serviceId,
        startAt: completedStart,
        status: 'completed'
      });
      appointments.push({
        id: seededId(3000 + index),
        patient,
        serviceId,
        startAt: confirmedStart,
        status: 'confirmed'
      });
    }

    await bulkInsert(client, 'appointments', [
      'id', 'therapist_id', 'client_name', 'client_email', 'client_phone', 'service_id',
      'duration_minutes', 'buffer_minutes', 'start_at', 'end_at', 'time_zone', 'status',
      'expires_at', 'patient_user_id'
    ], appointments.map(appointment => {
      const endAt = addTorontoMinutes(appointment.startAt, 75);
      return [
        appointment.id, 1, appointment.patient.name, appointment.patient.email, appointment.patient.phone,
        appointment.serviceId, 60, 15, appointment.startAt, endAt, 'America/Toronto',
        appointment.status, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        appointment.patient.id
      ];
    }), 'ON CONFLICT (id) DO NOTHING');

    const intakeRows = [];
    const consentRows = [];
    for (const appointment of appointments) {
      const healthAnswers = {
        fullName: appointment.patient.name,
        email: appointment.patient.email,
        phoneHome: '647-555-0101',
        phoneCell: appointment.patient.phone,
        phoneWork: '',
        addrStreet: '100 Fictional Test Street',
        addrUnit: '2',
        addrCity: 'Erin',
        addrProv: 'ON',
        addrPostal: 'N0B 1T0',
        dob: '1985-04-12',
        age: '41',
        occupation: 'Fictional test occupation',
        referral: 'Fictional test referral',
        perm_news: false,
        perm_promo: false,
        insurance: 'yes',
        doctorRef: 'yes',
        docName: 'Dr Fictional Example',
        docPhone: '647-555-0199',
        lastCheckup: '2026-06-01',
        docStreet: '200 Fictional Medical Road',
        docUnit: '1',
        docCity: 'Erin',
        docProv: 'ON',
        docPostal: 'N0B 1T0',
        prevMassage: 'yes',
        lastMassage: '2026-01',
        hcp_chiro: false,
        hcp_physio: true,
        hcp_naturo: false,
        hcp_osteo: false,
        hcp_other: '',
        ins1_company: 'Fictional Benefit Plan',
        ins1_ph_fname: appointment.patient.name.split(' ')[0],
        ins1_ph_lname: appointment.patient.name.split(' ').slice(1).join(' '),
        ins1_policy_num: 'FICTIONAL-12345',
        ins1_cert_id: 'FICTIONAL-CERT-1',
        ins1_dob: '1985-04-12',
        ins1_patient_fname: appointment.patient.name.split(' ')[0],
        ins1_patient_lname: appointment.patient.name.split(' ').slice(1).join(' '),
        ins1_relationship: 'Policy Holder',
        hasSecondaryIns: true,
        ins2_company: 'Fictional Secondary Plan',
        ins2_ph_fname: 'Fictional',
        ins2_ph_lname: 'Policyholder',
        ins2_policy_num: 'FICTIONAL-SECONDARY',
        ins2_cert_id: 'FICTIONAL-CERT-2',
        ins2_dob: '1980-02-03',
        ins2_patient_fname: appointment.patient.name.split(' ')[0],
        ins2_patient_lname: appointment.patient.name.split(' ').slice(1).join(' '),
        ins2_relationship: 'Spouse',
        ins_authorization: true,
        meds: 'Fictional test medication',
        illnesses: 'Fictional illness history, 2020',
        allergies: 'Fictional test allergy',
        famHistory: 'Fictional family history',
        accidents: 'Fictional accident history, 2019',
        otherConditions: 'Fictional test condition',
        markedAreas: 'Neck, Upper Back',
        c_faint: false,
        c_sleep: false,
        c_stress: true,
        c_head: false,
        c_nerv: false,
        c_numb: false,
        c_para: false,
        c_hbp: true,
        c_lbp: false,
        c_ha: false,
        c_asth: false,
        c_neck: true,
        c_shld: true,
        c_arth: false,
        c_diab: false,
        c_impl: false,
        c_impl_where: '',
        c_preg: false,
        c_preg_date: '',
        ls_exercise: 'mostly',
        ls_water: 'yes',
        ls_sleep: 'mostly',
        ls_eating: 'yes',
        signDate: new Date().toISOString().slice(0, 10),
        signature: 'data:image/png;base64,ZmFrZS1zaWduYXR1cmU='
      };
      intakeRows.push([
        seededId(9000 + appointmentNumber(appointment.id)),
        appointment.patient.id,
        appointment.id,
        1,
        security.encrypt({
          schemaVersion: 1,
          answers: healthAnswers,
          signedAt: new Date().toISOString(),
          conditions: ['Fictional test condition'],
          medications: [],
          allergies: [],
          emergencyContact: 'Fictional Emergency Contact',
          treatmentPreferences: 'Fictional test preference',
          signatureName: appointment.patient.name,
          confirmed: true
        })
      ]);
      consentRows.push([
        seededId(11000 + appointmentNumber(appointment.id)),
        appointment.patient.id,
        appointment.id,
        1,
        security.encrypt({
          treatmentConsent: 'Fictional test consent only.',
          signatureName: appointment.patient.name,
          confirmed: true
        })
      ]);
    }
    await bulkInsert(client, 'patient_intake_records',
      ['id', 'patient_user_id', 'appointment_id', 'form_version', 'encrypted_payload'],
      intakeRows, 'ON CONFLICT (appointment_id, form_version) DO NOTHING');
    await bulkInsert(client, 'treatment_consents',
      ['id', 'patient_user_id', 'appointment_id', 'consent_version', 'encrypted_payload'],
      consentRows, 'ON CONFLICT (appointment_id, consent_version) DO NOTHING');

    const soapRows = [];
    const versionRows = [];
    for (let index = 0; index < appointments.length; index += 1) {
      const appointment = appointments[index];
      const isSigned = appointment.status === 'completed';
      const noteId = seededId(13000 + index);
      const status = isSigned ? 'signed' : 'draft';
      const payload = {
        mode: 'advanced',
        templateId: 'massage_soap',
        subjective: 'Fictional client reports routine wellness goals.',
        objective: 'Fictional observations entered for local testing.',
        treatment: 'Fictional treatment delivered in a test record.',
        assessment: 'Fictional test assessment; not clinical advice.',
        plan: 'Fictional follow-up plan for interface testing.',
        followUp: 'Follow up at the next fictional appointment.',
        techniques: ['Fictional technique'],
        pressure: 'light',
        areasTreated: ['Fictional area'],
        bodyMap: [{ area: 'Fictional area', finding: 'Fictional test finding' }]
      };
      const encryptedPayload = security.encrypt(payload);
      soapRows.push([
        noteId, appointment.id, appointment.patient.id, THERAPIST_ID, 'advanced',
        encryptedPayload, status, isSigned ? new Date().toISOString() : null,
        isSigned ? THERAPIST_ID : null
      ]);
      versionRows.push([
        seededId(15000 + index), noteId, 1, THERAPIST_ID, 'advanced', status, encryptedPayload
      ]);
    }
    await bulkInsert(client, 'soap_notes', [
      'id', 'appointment_id', 'patient_user_id', 'therapist_user_id', 'note_mode',
      'encrypted_payload', 'status', 'signed_at', 'signed_by'
    ], soapRows, 'ON CONFLICT (appointment_id) DO NOTHING');
    await bulkInsert(client, 'soap_note_versions', [
      'id', 'soap_note_id', 'version', 'therapist_user_id', 'note_mode', 'note_status', 'encrypted_payload'
    ], versionRows, 'ON CONFLICT (soap_note_id, version) DO NOTHING');

    const invoices = patients.map((patient, index) => {
      const invoiceId = seededId(17000 + index);
      const paymentId = seededId(18000 + index);
      const appointment = appointments[index * 2];
      const invoiceNumber = `DEMO-${new Date().getUTCFullYear()}-${String(1000 + appointmentNumber(appointment.id)).padStart(4, '0')}`;
      const amountCents = 8500 + (index % 5) * 500;
      const invoicePayload = {
        invoiceNumber,
        lineItems: [{
          description: 'Fictional test therapy service',
          durationMinutes: 60,
          amountCents
        }],
        subtotalCents: Math.round(amountCents * 100 / 113),
        hstCents: amountCents - Math.round(amountCents * 100 / 113),
        metadata: {
          invoiceDate: appointment.startAt.slice(0, 10),
          invoiceTime: appointment.startAt.slice(11, 16),
          therapistName: 'Taylor Example',
          patientAddress: '100 Fictional Test Street',
          patientCity: 'Erin, ON N0B 1T0',
          signedDate: appointment.startAt.slice(0, 10)
        }
      };
      return {
        patient,
        invoiceId,
        paymentId,
        receiptId: seededId(19000 + index),
        appointment,
        invoiceNumber,
        invoicePayload,
        amountCents,
        paid: index >= 10,
        paymentReceivedAt: new Date().toISOString()
      };
    });
    await bulkInsert(client, 'clinic_invoices', [
      'id', 'appointment_id', 'patient_user_id', 'therapist_user_id', 'service_description',
      'therapist_registration', 'service_date', 'amount_cents', 'status',
      'invoice_number', 'encrypted_payload'
    ], invoices.map(invoice => [
      invoice.invoiceId, invoice.appointment.id, invoice.patient.id, THERAPIST_ID,
      'Fictional test therapy service', 'DEVELOPMENT ONLY', invoice.appointment.startAt.slice(0, 10),
      invoice.amountCents, invoice.paid ? 'paid' : 'open',
      invoice.invoiceNumber, security.encrypt(invoice.invoicePayload)
    ]), 'ON CONFLICT (appointment_id) DO NOTHING');
    await bulkInsert(client, 'clinic_payments', [
      'id', 'invoice_id', 'recorded_by', 'method', 'amount_cents', 'received_at', 'reference'
    ], invoices.filter(invoice => invoice.paid).map(invoice => [
      invoice.paymentId, invoice.invoiceId, THERAPIST_ID, 'etransfer', invoice.amountCents,
      invoice.paymentReceivedAt, 'FICTIONAL-TEST'
    ]), 'ON CONFLICT (id) DO NOTHING');
    await bulkInsert(client, 'clinic_receipts', [
      'id', 'invoice_id', 'payment_id', 'issued_by', 'receipt_number', 'issued_at',
      'template_version', 'encrypted_template_payload'
    ], invoices.filter(invoice => invoice.paid).map(invoice => [
      invoice.receiptId,
      invoice.invoiceId,
      invoice.paymentId,
      THERAPIST_ID,
      `DEMO-${new Date().getUTCFullYear()}-${String(appointmentNumber(invoice.appointment.id)).padStart(3, '0')}`,
      invoice.paymentReceivedAt,
      1,
      security.encrypt({
        templateVersion: 1,
        receipt: {
          id: invoice.receiptId,
          receiptNumber: `DEMO-${new Date().getUTCFullYear()}-${String(appointmentNumber(invoice.appointment.id)).padStart(3, '0')}`,
          issuedAt: invoice.paymentReceivedAt,
          balanceCents: 0
        },
        invoice: {
          id: invoice.invoiceId,
          invoiceNumber: invoice.invoiceNumber,
          service: 'Fictional test therapy service',
          serviceDate: invoice.appointment.startAt.slice(0, 10),
          therapistRegistration: 'DEVELOPMENT ONLY',
          amountCents: invoice.amountCents,
          currency: 'CAD',
          patient: invoice.patient.name,
          patientPhone: invoice.patient.phone,
          therapist: 'Taylor Example',
          appointmentStartAt: invoice.appointment.startAt,
          durationMinutes: 60,
          details: invoice.invoicePayload
        },
        payment: {
          id: invoice.paymentId,
          amountCents: invoice.amountCents,
          method: 'etransfer',
          receivedAt: invoice.paymentReceivedAt,
          reference: 'FICTIONAL-TEST'
        }
      })
    ]), 'ON CONFLICT (payment_id) DO NOTHING');

    await bulkInsert(client, 'clinic_patient_memos',
      ['id', 'patient_user_id', 'author_user_id', 'encrypted_payload'],
      patients.map((patient, index) => [
        seededId(21000 + index), patient.id, THERAPIST_ID,
        security.encrypt({
          title: 'Fictional test memo',
          body: `Fictional client file memo for demo client ${String(index + 1).padStart(3, '0')}.`
        })
      ]), 'ON CONFLICT (id) DO NOTHING');

    await bulkInsert(client, 'clinic_patient_files',
      ['id', 'patient_user_id', 'uploaded_by', 'encrypted_payload'],
      patients.map((patient, index) => {
        const content = Buffer.from(`Fictional test document for demo client ${String(index + 1).padStart(3, '0')}.`);
        return [
          seededId(22000 + index), patient.id, THERAPIST_ID,
          security.encrypt({
            fileName: `fictional-test-record-${String(index + 1).padStart(3, '0')}.txt`,
            contentType: 'text/plain',
            sizeBytes: content.length,
            contentBase64: content.toString('base64')
          })
        ];
      }), 'ON CONFLICT (id) DO NOTHING');

    await bulkInsert(client, 'clinic_patient_communications',
      ['id', 'patient_user_id', 'author_user_id', 'appointment_id', 'encrypted_payload', 'occurred_at'],
      patients.map((patient, index) => [
        seededId(23000 + index), patient.id, THERAPIST_ID, appointments[index * 2].id,
        security.encrypt({
          channel: 'email',
          direction: 'outbound',
          status: 'delivered',
          summary: 'Fictional test communication log entry.'
        }),
        new Date().toISOString()
      ]), 'ON CONFLICT (id) DO NOTHING');

    await client.query('COMMIT');
    console.info(
      `Test mode seeded ${CLIENT_COUNT} fictional clients with appointments, forms, ` +
      'SOAP drafts/signed notes, invoices, payments, receipts, memos, uploads, and communication entries.'
    );
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Test data rollback failed:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

function bulkInsert(client, table, columns, rows, conflictClause) {
  if (!rows.length) return Promise.resolve();
  const values = [];
  const tuples = rows.map(row => {
    const placeholders = row.map(value => {
      values.push(value);
      return `$${values.length}`;
    });
    return `(${placeholders.join(', ')})`;
  });
  return client.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')} ${conflictClause}`,
    values
  );
}

function seededId(number) {
  return `d3a00000-0000-4000-8000-${String(number).padStart(12, '0')}`;
}

function appointmentNumber(id) {
  return Number(id.slice(-12));
}

function torontoTimestamp(value) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(value));
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day} ${fields.hour}:${fields.minute}:${fields.second}`;
}

function addTorontoMinutes(value, minutes) {
  const [date, time] = value.split(' ');
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute, second] = time.split(':').map(Number);
  const localClock = new Date(Date.UTC(year, month - 1, day, hour, minute + minutes, second));
  const fields = {
    year: localClock.getUTCFullYear(),
    month: String(localClock.getUTCMonth() + 1).padStart(2, '0'),
    day: String(localClock.getUTCDate()).padStart(2, '0'),
    hour: String(localClock.getUTCHours()).padStart(2, '0'),
    minute: String(localClock.getUTCMinutes()).padStart(2, '0'),
    second: String(localClock.getUTCSeconds()).padStart(2, '0')
  };
  return `${fields.year}-${fields.month}-${fields.day} ${fields.hour}:${fields.minute}:${fields.second}`;
}
