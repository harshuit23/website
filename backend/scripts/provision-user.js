import { randomUUID } from 'node:crypto';
import pg from 'pg';

const [emailArg, nameArg, roleArg, registrationArg = null] = process.argv.slice(2);
const email = emailArg?.trim().toLowerCase();
const name = nameArg?.trim();
const role = roleArg;

if (!email || !name || !['therapist', 'admin'].includes(role)) {
  console.error('Usage: npm run provision-user -- <email> "<display name>" therapist|admin [registration-number]');
  process.exitCode = 2;
} else if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL must point to the private PostgreSQL database.');
  process.exitCode = 2;
} else {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const result = await pool.query(
      `INSERT INTO clinic_users (id, email, display_name, role, registration_number)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         role = EXCLUDED.role,
         registration_number = EXCLUDED.registration_number,
         active = true,
         updated_at = now()
       RETURNING id, role`,
      [randomUUID(), email, name, role, registrationArg?.trim() || null]
    );
    console.log(`Provisioned ${result.rows[0].role} account ${result.rows[0].id}. A sign-in link will be delivered after SMTP is configured.`);
  } catch (error) {
    console.error(`Account provisioning failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
