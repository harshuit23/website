CREATE TABLE IF NOT EXISTS google_calendar_oauth_states (
  state_hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS google_calendar_oauth_states_expiry_idx
  ON google_calendar_oauth_states (expires_at);

CREATE TABLE IF NOT EXISTS google_calendar_connection (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  refresh_token_encrypted bytea NOT NULL,
  selected_calendar_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
  appointment_calendar_id text,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE appointments
  ADD COLUMN IF NOT EXISTS calendar_id text,
  ADD COLUMN IF NOT EXISTS calendar_event_id text;
