ALTER TABLE patient_intake_records
  ADD COLUMN IF NOT EXISTS payload_schema_version smallint NOT NULL DEFAULT 1
    CHECK (payload_schema_version > 0),
  ADD COLUMN IF NOT EXISTS pdf_storage_key text,
  ADD COLUMN IF NOT EXISTS pdf_sha256 char(64)
    CHECK (pdf_sha256 IS NULL OR pdf_sha256 ~ '^[0-9a-f]{64}$');