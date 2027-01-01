ALTER TABLE clinic_invoices
  ADD COLUMN IF NOT EXISTS invoice_number text,
  ADD COLUMN IF NOT EXISTS encrypted_payload bytea;

CREATE UNIQUE INDEX IF NOT EXISTS clinic_invoices_invoice_number_unique
  ON clinic_invoices (invoice_number)
  WHERE invoice_number IS NOT NULL;
