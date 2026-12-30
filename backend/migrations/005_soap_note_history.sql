CREATE TABLE IF NOT EXISTS soap_note_versions (
  id uuid PRIMARY KEY,
  soap_note_id uuid NOT NULL REFERENCES soap_notes(id),
  version integer NOT NULL CHECK (version > 0),
  therapist_user_id uuid NOT NULL REFERENCES clinic_users(id),
  note_mode text NOT NULL CHECK (note_mode IN ('quick', 'advanced')),
  note_status text NOT NULL CHECK (note_status IN ('draft', 'signed')),
  encrypted_payload bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (soap_note_id, version)
);

CREATE INDEX IF NOT EXISTS soap_note_versions_note_created_idx
  ON soap_note_versions (soap_note_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_soap_version_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'SOAP note versions are append-only';
END;
$$;

DROP TRIGGER IF EXISTS soap_note_versions_immutable ON soap_note_versions;
CREATE TRIGGER soap_note_versions_immutable
  BEFORE UPDATE OR DELETE ON soap_note_versions
  FOR EACH ROW EXECUTE FUNCTION prevent_soap_version_mutation();
