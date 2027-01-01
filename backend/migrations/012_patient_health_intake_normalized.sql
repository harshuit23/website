CREATE TABLE IF NOT EXISTS patient_profiles (
  patient_user_id uuid PRIMARY KEY REFERENCES clinic_users(id),
  date_of_birth date,
  occupation text,
  referral text,
  street_address text,
  unit text,
  city text,
  province text,
  postal_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_contacts (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid REFERENCES patient_intake_records(id),
  contact_type text NOT NULL CHECK (contact_type IN ('email', 'home_phone', 'cell_phone', 'work_phone')),
  value text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  effective_from timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS patient_contacts_patient_idx
  ON patient_contacts (patient_user_id, effective_from DESC);

CREATE TABLE IF NOT EXISTS patient_emergency_contacts (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid REFERENCES patient_intake_records(id),
  full_name text,
  relationship text,
  phone text,
  effective_from timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_healthcare_contacts (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid REFERENCES patient_intake_records(id),
  full_name text,
  phone text,
  street_address text,
  unit text,
  city text,
  province text,
  postal_code text,
  effective_from timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_insurance_plans (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  priority text NOT NULL CHECK (priority IN ('primary', 'secondary')),
  company_name text,
  policy_holder_first_name text,
  policy_holder_last_name text,
  policy_number text,
  certificate_id text,
  policy_holder_date_of_birth date,
  patient_first_name text,
  patient_last_name text,
  relationship text,
  insurance_authorized boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS patient_insurance_intake_priority_idx
  ON patient_insurance_plans (intake_id, priority);

CREATE TABLE IF NOT EXISTS patient_medications (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  medication_text text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_allergies (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  allergy_text text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_medical_conditions (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  source text NOT NULL CHECK (source IN ('checklist', 'narrative', 'family_history', 'accident', 'body_mark')),
  code text,
  description text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  family_history boolean NOT NULL DEFAULT false,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS patient_medical_conditions_patient_idx
  ON patient_medical_conditions (patient_user_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS patient_lifestyle_responses (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  exercise text CHECK (exercise IN ('yes', 'no', 'mostly')),
  water text CHECK (water IN ('yes', 'no', 'mostly')),
  sleep text CHECK (sleep IN ('yes', 'no', 'mostly')),
  eating text CHECK (eating IN ('yes', 'no', 'mostly')),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_treatment_preferences (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  previous_massage text CHECK (previous_massage IN ('yes', 'no')),
  last_massage text,
  chiropractor boolean NOT NULL DEFAULT false,
  physiotherapist boolean NOT NULL DEFAULT false,
  naturopath boolean NOT NULL DEFAULT false,
  osteopath boolean NOT NULL DEFAULT false,
  other_practitioner text,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_body_markings (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  diagram_id text NOT NULL,
  area text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_consents (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  consent_type text NOT NULL,
  consent_version text NOT NULL,
  consent_text_hash char(64) NOT NULL CHECK (consent_text_hash ~ '^[0-9a-f]{64}$'),
  acknowledged boolean NOT NULL DEFAULT false,
  signed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_signatures (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  signature_sha256 char(64) NOT NULL CHECK (signature_sha256 ~ '^[0-9a-f]{64}$'),
  signed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS patient_documents (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  intake_id uuid NOT NULL REFERENCES patient_intake_records(id),
  appointment_id uuid REFERENCES appointments(id),
  document_type text NOT NULL CHECK (document_type IN ('health_intake_pdf', 'consent', 'receipt', 'other')),
  mime_type text NOT NULL,
  storage_key text NOT NULL,
  file_size bigint NOT NULL CHECK (file_size > 0),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  encryption_key_id text,
  status text NOT NULL DEFAULT 'stored' CHECK (status IN ('pending', 'stored', 'deleted')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS patient_documents_patient_created_idx
  ON patient_documents (patient_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS patient_intake_idempotency_keys (
  key_hash char(64) PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  appointment_id uuid NOT NULL REFERENCES appointments(id),
  intake_id uuid REFERENCES patient_intake_records(id),
  status integer NOT NULL,
  response_body jsonb,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE patient_intake_records
  ADD COLUMN IF NOT EXISTS consent_version text,
  ADD COLUMN IF NOT EXISTS signed_at timestamptz,
  ADD COLUMN IF NOT EXISTS idempotency_key_hash char(64);