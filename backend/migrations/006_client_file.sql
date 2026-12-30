CREATE TABLE IF NOT EXISTS clinic_patient_memos (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  author_user_id uuid NOT NULL REFERENCES clinic_users(id),
  encrypted_payload bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS clinic_patient_memos_patient_created_idx
  ON clinic_patient_memos (patient_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS clinic_patient_files (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  uploaded_by uuid NOT NULL REFERENCES clinic_users(id),
  encrypted_payload bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS clinic_patient_files_patient_created_idx
  ON clinic_patient_files (patient_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS clinic_patient_communications (
  id uuid PRIMARY KEY,
  patient_user_id uuid NOT NULL REFERENCES clinic_users(id),
  author_user_id uuid NOT NULL REFERENCES clinic_users(id),
  appointment_id uuid REFERENCES appointments(id),
  encrypted_payload bytea NOT NULL,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS clinic_patient_communications_patient_occurred_idx
  ON clinic_patient_communications (patient_user_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION prevent_client_file_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Client file records are append-only';
END;
$$;

DROP TRIGGER IF EXISTS clinic_patient_memos_immutable ON clinic_patient_memos;
CREATE TRIGGER clinic_patient_memos_immutable
  BEFORE UPDATE OR DELETE ON clinic_patient_memos
  FOR EACH ROW EXECUTE FUNCTION prevent_client_file_mutation();

DROP TRIGGER IF EXISTS clinic_patient_files_immutable ON clinic_patient_files;
CREATE TRIGGER clinic_patient_files_immutable
  BEFORE UPDATE OR DELETE ON clinic_patient_files
  FOR EACH ROW EXECUTE FUNCTION prevent_client_file_mutation();

DROP TRIGGER IF EXISTS clinic_patient_communications_immutable ON clinic_patient_communications;
CREATE TRIGGER clinic_patient_communications_immutable
  BEFORE UPDATE OR DELETE ON clinic_patient_communications
  FOR EACH ROW EXECUTE FUNCTION prevent_client_file_mutation();
