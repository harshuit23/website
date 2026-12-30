CREATE TABLE IF NOT EXISTS clinic_users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  phone text,
  registration_number text,
  role text NOT NULL CHECK (role IN ('patient', 'therapist', 'admin')),
  active boolean NOT NULL DEFAULT true,
  email_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE google_calendar_oauth_states
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES clinic_users(id);
ALTER TABLE google_calendar_connection
  ADD COLUMN IF NOT EXISTS owner_user_id uuid REFERENCES clinic_users(id);

CREATE TABLE IF NOT EXISTS clinic_login_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES clinic_users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS clinic_login_tokens_expiry_idx ON clinic_login_tokens (expires_at);

CREATE TABLE IF NOT EXISTS clinic_sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES clinic_users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS clinic_sessions_expiry_idx ON clinic_sessions (expires_at);

ALTER TABLE appointments
  ADD COLUMN IF NOT EXISTS patient_user_id uuid REFERENCES clinic_users(id);

ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_status_check;
ALTER TABLE appointments ADD CONSTRAINT appointments_status_check
  CHECK (status IN ('pending', 'confirmed', 'rejected', 'expired', 'completed'));

CREATE INDEX IF NOT EXISTS appointments_patient_start_idx
  ON appointments (patient_user_id, start_at DESC);

CREATE TABLE IF NOT EXISTS patient_intake_records (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  appointment_id uuid NOT NULL REFERENCES appointments(id),
  form_version integer NOT NULL,
  encrypted_payload bytea NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  supersedes_id uuid REFERENCES patient_intake_records(id),
  UNIQUE (appointment_id, form_version)
);

CREATE TABLE IF NOT EXISTS treatment_consents (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  appointment_id uuid NOT NULL REFERENCES appointments(id),
  consent_version integer NOT NULL,
  encrypted_payload bytea NOT NULL,
  signed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (appointment_id, consent_version)
);

CREATE TABLE IF NOT EXISTS soap_notes (
  id uuid PRIMARY KEY,
  appointment_id uuid NOT NULL UNIQUE REFERENCES appointments(id),
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  therapist_user_id uuid NOT NULL REFERENCES clinic_users(id),
  note_mode text NOT NULL CHECK (note_mode IN ('quick', 'advanced')),
  encrypted_payload bytea NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'signed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  signed_at timestamptz,
  signed_by uuid REFERENCES clinic_users(id)
);

CREATE TABLE IF NOT EXISTS soap_note_amendments (
  id uuid PRIMARY KEY,
  soap_note_id uuid NOT NULL REFERENCES soap_notes(id),
  author_user_id uuid NOT NULL REFERENCES clinic_users(id),
  encrypted_payload bytea NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 5 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clinic_invoices (
  id uuid PRIMARY KEY,
  appointment_id uuid NOT NULL UNIQUE REFERENCES appointments(id),
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  therapist_user_id uuid NOT NULL REFERENCES clinic_users(id),
  service_description text NOT NULL,
  therapist_registration text NOT NULL,
  service_date date NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  currency char(3) NOT NULL DEFAULT 'CAD',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'void')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clinic_payments (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES clinic_invoices(id),
  recorded_by uuid NOT NULL REFERENCES clinic_users(id),
  method text NOT NULL CHECK (method IN ('etransfer', 'insurance', 'cash', 'card', 'other')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  received_at timestamptz NOT NULL,
  reference text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clinic_refunds (
  id uuid PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES clinic_payments(id),
  recorded_by uuid NOT NULL REFERENCES clinic_users(id),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  reason text NOT NULL CHECK (length(reason) BETWEEN 5 AND 500),
  refunded_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clinic_receipts (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES clinic_invoices(id),
  payment_id uuid NOT NULL UNIQUE REFERENCES clinic_payments(id),
  issued_by uuid NOT NULL REFERENCES clinic_users(id),
  receipt_number text NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clinic_audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id uuid REFERENCES clinic_users(id),
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION prevent_clinic_audit_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Clinic audit records are append-only';
END;
$$;

DROP TRIGGER IF EXISTS clinic_audit_log_immutable ON clinic_audit_log;
CREATE TRIGGER clinic_audit_log_immutable
  BEFORE UPDATE OR DELETE ON clinic_audit_log
  FOR EACH ROW EXECUTE FUNCTION prevent_clinic_audit_mutation();

CREATE OR REPLACE FUNCTION prevent_signed_soap_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'signed' THEN
    RAISE EXCEPTION 'Signed SOAP notes are immutable; create an amendment';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS soap_notes_signed_immutable ON soap_notes;
CREATE TRIGGER soap_notes_signed_immutable
  BEFORE UPDATE OR DELETE ON soap_notes
  FOR EACH ROW EXECUTE FUNCTION prevent_signed_soap_mutation();

CREATE OR REPLACE FUNCTION prevent_amendment_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'SOAP amendments are append-only';
END;
$$;

DROP TRIGGER IF EXISTS soap_amendments_immutable ON soap_note_amendments;
CREATE TRIGGER soap_amendments_immutable
  BEFORE UPDATE OR DELETE ON soap_note_amendments
  FOR EACH ROW EXECUTE FUNCTION prevent_amendment_mutation();
