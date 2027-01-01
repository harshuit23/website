import { Pool } from 'pg';
import { applyMigrations } from '../src/server.js';
import { createClinicSecurity } from '../src/clinic-security.js';
import { seedDevelopmentData } from '../src/development-seed.js';

const databaseUrl = process.env.DATABASE_URL;
const allowSeed = process.env.ALLOW_DEMO_SEED === 'true';
const confirmedDatabaseName = process.env.DEMO_DATABASE_NAME?.trim();
const encryptionKeyBase64 = process.env.CLINICAL_DATA_ENCRYPTION_KEY;

if (!allowSeed) {
  throw new Error('Set ALLOW_DEMO_SEED=true to run the demo-data seed.');
}
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required.');
}
if (!confirmedDatabaseName) {
  throw new Error('Set DEMO_DATABASE_NAME to the exact disposable test database name.');
}

let clinicalDataEncryptionKey;
try {
  clinicalDataEncryptionKey = encryptionKeyBase64
    ? Buffer.from(encryptionKeyBase64, 'base64')
    : null;
} catch {
  throw new Error('CLINICAL_DATA_ENCRYPTION_KEY must be base64-encoded.');
}
if (!clinicalDataEncryptionKey || clinicalDataEncryptionKey.length !== 32) {
  throw new Error('CLINICAL_DATA_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
}

const pool = new Pool({ connectionString: databaseUrl });
try {
  const databaseIdentity = await pool.query('SELECT current_database() AS name');
  const databaseName = databaseIdentity.rows[0].name;
  if (databaseName !== confirmedDatabaseName) {
    throw new Error(`Refusing to seed database "${databaseName}"; expected "${confirmedDatabaseName}".`);
  }

  await applyMigrations(pool);
  const security = createClinicSecurity({
    clinicalDataEncryptionKey,
    localDevelopmentMode: true,
    smtpHost: '',
    smtpFrom: '',
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: '',
    smtpPassword: ''
  });
  await seedDevelopmentData(pool, security);

  const counts = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM clinic_users WHERE role = 'patient') AS patients,
      (SELECT count(*)::int FROM appointments) AS appointments,
      (SELECT count(*)::int FROM patient_intake_records) AS intakes,
      (SELECT count(*)::int FROM treatment_consents) AS consents
  `);
  console.info(`Demo seed completed for database "${databaseName}".`);
  console.info(JSON.stringify(counts.rows[0], null, 2));
} catch (error) {
  console.error(`Demo database seed failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
