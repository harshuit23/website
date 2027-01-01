ALTER TABLE clinic_receipts
  RENAME COLUMN encrypted_payload TO encrypted_template_payload;

ALTER TABLE clinic_receipts
  ADD COLUMN template_version smallint NOT NULL DEFAULT 1
    CHECK (template_version > 0);