ALTER TABLE clinic_receipts
  ADD COLUMN IF NOT EXISTS encrypted_payload bytea;
