# ErinGlen Wellness backend

## Current implementation

The backend includes appointment scheduling, Google Calendar free/busy integration, account portals, encrypted intake and consent forms, draft and signed SOAP notes with amendments, manual invoice/payment tracking, and PDF receipts. Email login links and generic patient/therapist notifications are sent only when SMTP is configured. Database migrations run automatically when the API starts.

The Cloudflare Pages website is preserved. `portal.html` and `therapist.html` are separate static portal pages and can be uploaded with the existing website when ready. The appointment form in `index.html` uses `appointment-booking.js` to call `https://api.eringlenwellness.ca`.

**Use fictional data only.** Booking and clinical portal features default to disabled. This application is a development implementation, not a compliance certification or authorization to store real patient information. Obtain privacy, legal, security, and operational review before using real data.

## Project structure

```text
appointment-booking.js
portal.html
portal.js
therapist.html
therapist.js
backend/
  Dockerfile
  migrations/001_appointment_scheduling.sql
  migrations/002_add_20_minute_duration.sql
  migrations/003_google_calendar_integration.sql
  migrations/004_portals_clinical_billing.sql
  scripts/provision-user.js
  src/google-calendar.js
  src/clinic-routes.js
  src/clinic-security.js
  src/pglite-database.js
  src/server.js
  test/google-calendar.test.js
  test/pglite.test.js
  test/server.test.js
compose.yaml
.env.example
```

## 1. Configure and start on Ubuntu

Run commands from the repository root containing `compose.yaml`:

```sh
cd ~/website/website
cp .env.example .env
openssl rand -hex 32
nano .env
```

Set `POSTGRES_PASSWORD` to a generated value. Set `STAFF_API_TOKEN` to a separate, long random value (generate one with `openssl rand -hex 32`). Leave:

```dotenv
ENABLE_BOOKING_REQUESTS=false
ENABLE_CLINICAL_FEATURES=false
FRONTEND_ORIGIN=https://eringlenwellness.ca
```

Keep `.env` private and never commit or paste its secrets. Start the database and API:

```sh
docker compose up -d --build db api
docker compose ps
docker compose logs --tail=80 db api
```

The API is bound to `127.0.0.1:${API_HOST_PORT:-3001}` on Ubuntu. Set `API_HOST_PORT=3001` in `.env` if that is the host port used by the Ubuntu Tunnel connector. PostgreSQL has no published host port and uses a persistent Docker volume.

Verify locally (replace 3001 with your configured host port):

```sh
curl -i http://127.0.0.1:3001/health
curl -i -H 'Origin: https://eringlenwellness.ca' \
  https://api.eringlenwellness.ca/api/v1/services
curl -i -H 'Origin: https://eringlenwellness.ca' \
  'https://api.eringlenwellness.ca/api/v1/availability?date=2030-01-15&serviceId=swedish-massage&durationMinutes=60'
```

The `2030-01-15` date above is only a predictable example date; the endpoint rejects past dates. `/health` should return HTTP 200 and report a connected database. Availability times are in `America/Toronto`.

### Portals, email, and clinical-data key

The patient and therapist portals require `ENABLE_CLINICAL_FEATURES=true` and a dedicated 32-byte encryption key encoded in Base64. Generate a key with `openssl rand -base64 32`, store it in `.env`, and keep a protected backup separate from PostgreSQL backups. Losing or rotating the key without a migration makes encrypted forms and SOAP notes unreadable. SMTP is required for verification and sign-in links; set `SMTP_HOST`, `SMTP_FROM`, and, when needed, the matching `SMTP_USER` and `SMTP_PASSWORD`. For port 465 set `SMTP_SECURE=true`; for typical port 587 use `false`.

Leave both booking and clinical features disabled until the separate controls/review are complete. To enable the development portals, set the clinical key and `ENABLE_CLINICAL_FEATURES=true`, then recreate the API:

```sh
docker compose up -d --build api
docker compose logs --tail=80 api
```

After migrations complete, provision therapist/admin accounts from the API container (SMTP must work for sign-in links):

```sh
docker compose exec api npm run provision-user -- therapist@example.invalid "Example Therapist" therapist 12345
docker compose exec api npm run provision-user -- admin@example.invalid "Example Admin" admin
```

Use the `.invalid` example addresses only in development; replace with clinic-controlled addresses after review. The patient portal links verified accounts to previous guest appointments by exact email match. Do not treat this as robust identity proofing.

## 2. Cloudflare Tunnel

The published hostname is `api.eringlenwellness.ca`. Use **Published application** for this Tunnel route.

- If `cloudflared` is installed directly on Ubuntu, point the Tunnel service at `http://localhost:3001`, or `http://localhost:3001` when `API_HOST_PORT=3001`.
- If `cloudflared` runs as the optional Compose service, use `http://api:3001` and start it with `docker compose --profile tunnel up -d cloudflared`. Put its token in `CLOUDFLARE_TUNNEL_TOKEN`.

Use only one connector arrangement for the same deployment. Do not open inbound router ports or publish PostgreSQL.

Public check:

```sh
curl -i -H 'Origin: https://eringlenwellness.ca' \
  https://api.eringlenwellness.ca/health
```

## 3. Appointment API

All `/api/*` requests require the exact `Origin: https://eringlenwellness.ca` header. This is a browser-origin policy, **not authentication**. The public booking POST is disabled unless `ENABLE_BOOKING_REQUESTS=true`.

- `GET /api/v1/services` — active services and allowed session lengths.
- `GET /api/v1/availability?date=YYYY-MM-DD&serviceId=...&durationMinutes=...` — open slots after subtracting pending and confirmed appointments.
- `POST /api/v1/appointment-requests` — creates a pending request; validates the service, duration, date, and slot on the server.
- `GET /api/v1/staff/appointment-requests?status=pending` — lists requests for staff.
- `PATCH /api/v1/staff/appointment-requests/{uuid}` with `{"status":"confirmed"}` or `{"status":"rejected"}` — staff decision.

Staff routes require `Authorization: Bearer <STAFF_API_TOKEN>`. The token is an interim operator credential for command-line use, not a therapist portal or full account system. Never put it in website JavaScript or browser storage. To make a staff API request from Ubuntu without saving the token in shell history:

```sh
read -rsp "Staff API token: " STAFF_API_TOKEN; echo
curl -i -H 'Origin: https://eringlenwellness.ca' \
  -H "Authorization: Bearer $STAFF_API_TOKEN" \
  'https://api.eringlenwellness.ca/api/v1/staff/appointment-requests?status=pending'
```

### Optional Google Calendar integration

The API can authorize one Google account, use free/busy from multiple selected calendars, recheck those calendars before staff confirmation, and create confirmed appointments on a dedicated writable calendar. Calendar event titles are generic and do not include patient identifiers or clinical details. Refresh tokens are encrypted at rest; protect and back up the encryption key separately from the database.

1. In Google Cloud Console, configure the OAuth consent screen and OAuth client. Add this exact redirect URI: `https://api.eringlenwellness.ca/api/v1/calendar/oauth/callback`. Google may require the OAuth app to be published or the therapist's account to be listed as a test user.
2. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, and a stable 32-byte encryption key in `.env`:

   ```sh
   openssl rand -base64 32
   ```

   Keep the generated key backed up securely. Losing it prevents decrypting the saved Google refresh token. Do not send it to the frontend, commit it, or reuse the PostgreSQL password.
3. Rebuild/restart the API so migration `003_google_calendar_integration.sql` is applied:

   ```sh
   docker compose up -d --build api
   ```

4. With the interim staff token, request a one-time authorization URL and open it in a browser signed into the RMT's Google account:

   ```sh
   curl -sS -H 'Origin: https://eringlenwellness.ca' \
     -H "Authorization: Bearer $STAFF_API_TOKEN" \
     https://api.eringlenwellness.ca/api/v1/staff/calendar/connect
   ```

5. After Google's callback reports connected, retrieve the accessible calendars and select the calendars that should block availability. Set an `appointmentCalendarId` to a calendar with writer/owner access:

   ```sh
   curl -sS -H 'Origin: https://eringlenwellness.ca' \
     -H "Authorization: Bearer $STAFF_API_TOKEN" \
     https://api.eringlenwellness.ca/api/v1/staff/calendar

   curl -i -X PUT -H 'Origin: https://eringlenwellness.ca' \
     -H "Authorization: Bearer $STAFF_API_TOKEN" -H 'Content-Type: application/json' \
     https://api.eringlenwellness.ca/api/v1/staff/calendar \
     --data '{"selectedCalendarIds":["calendar-id-from-list"],"appointmentCalendarId":"dedicated-calendar-id"}'
   ```

Once therapist accounts and SMTP are configured, Google Calendar can also be connected and managed from `therapist.html`. The interim bearer-token endpoints remain available for command-line administration. If Google is connected, inability to query a selected calendar fails availability closed. Approval also fails closed if external free/busy is unavailable or the dedicated calendar is not configured. If no Google connection exists, the scheduling API retains its existing database-only behavior.

The database uses a PostgreSQL exclusion constraint to prevent overlapping pending or confirmed appointments even when requests arrive concurrently. Pending requests reserve their times for 24 hours; expired requests stop blocking availability. A request is not confirmed until staff accepts it. With Calendar configured, staff confirmation rechecks external busy periods and creates a generic event on the dedicated calendar.

## 4. Patient and therapist portals

The static pages `portal.html` and `therapist.html` use passwordless email sign-in. Patient accounts are self-registered; therapist/admin accounts must be provisioned on the API host. The server stores hashed one-time login tokens and session identifiers, and browser cookies are HttpOnly and SameSite Strict. The exact allowed web origin is still required, but is not a substitute for authentication or other security controls.

Main route groups:

- `/api/v1/auth/*` — registration, sign-in link request, one-time verification, current account, and logout.
- `/api/v1/patient/*` — own linked appointments, intake, consent, and receipt listing.
- `/api/v1/therapist/*` — therapist dashboard and patient search (`?search=`); client-file contact, forms, appointment history, append-only memos, encrypted uploads, communication log and JSON export; SOAP draft/sign/amendment/history; invoices and payment/refund records.
- `/api/v1/receipts/{uuid}.pdf` — PDF receipt; patients can only download their own.
- `/api/v1/staff/*` — interim operator APIs. Therapist/admin session cookies are supported on staff actions; the bearer token is retained for command-line administration only.

The therapist portal has left navigation for Schedule, Client file, Treatment note, and Invoice. Schedule shows appointment requests and calendar configuration. Search patients in Client file to review or update contact name/phone, view submitted intake and consent forms and appointment history, add append-only memos, upload and download PDF/JPEG/PNG/TXT/CSV/DOCX files (maximum 5 MB each), and record inbound/outbound communications and outcomes. Client-file exports are JSON and include related forms, appointments, notes, memos, communication entries, and upload contents, with a 20 MB total upload-content limit; larger sets of uploads can be downloaded individually. Email is intentionally not editable in the contact form. The communication log records entries staff submit; it is not an email/SMS delivery provider or a delivery/open/click tracker.

In the Treatment note area, search patients by name, email, or phone, open their appointment history, then expand **Add or edit SOAP note** for a confirmed or completed appointment. The editor offers selectable note templates, keyboard-accessible Subjective/Objective/Treatment/Assessment/Plan/Attachments tabs, draft save/save-and-close, print, and an explicit confirmation before finalizing. Every save and signature creates an encrypted, append-only version snapshot; earlier versions can be loaded into an unsigned draft as the basis for a new saved version. Notes that existed before migration `005_soap_note_history.sql` have no historical snapshots; snapshots begin on their next save or signature. Patient SOAP history can be filtered by service and practitioner, reviewed, printed, or copied into another confirmed/completed appointment draft. Drafts can be updated only by the therapist who created them; signing makes a note immutable, with later changes recorded as amendments. The Attachments tab remains informational: uploaded client files are managed in Client file, not attached to SOAP notes. Intake/consent payloads, SOAP notes/amendments, memos, uploads, and communication summaries use AES-256-GCM application-level encryption, gated by `ENABLE_CLINICAL_FEATURES` and `CLINICAL_DATA_ENCRYPTION_KEY`. Invoices and payments are manual records only: no payment processor, card data, insurer adjudication, or automatic billing is integrated.

When SMTP is configured, the API emails one-time login links and sends generic update messages for appointment decisions, intake/consent submission, and payment/refund recording. Notifications do not contain clinical details. Delivery is synchronous and best-effort; there is no durable retry/outbox worker. API responses expose a notification status so failed delivery is not presented as success.

The API rate-limits appointment submissions to five requests per 15 minutes by Cloudflare's `CF-Connecting-IP` header (or the direct remote address for local calls). Ensure the public hostname is actually proxied through Cloudflare; never expose the loopback-bound API port.

## 4. Enable only for fictional-data testing

After setting a staff token, enable the booking endpoint only in a controlled development deployment:

```sh
# Edit .env and set ENABLE_BOOKING_REQUESTS=true, then:
docker compose up -d --force-recreate api
```

Test a booking with fictional details and a future date/time returned by the availability endpoint. Verify the pending request through the staff list endpoint, then confirm or reject it. Disable booking again afterward by setting `ENABLE_BOOKING_REQUESTS=false` and recreating the API.

The current migrations seed a placeholder therapist and the initial weekly hours reflected by the website. Review and update those hours and the placeholder therapist before any real booking use. Services offer 20/30/60/90-minute durations.

The initial services have a **15-minute changeover buffer** as a development default. Confirm the clinic's actual cleanup/buffer policy before use; it can be adjusted per service in PostgreSQL's `services.buffer_minutes`. Availability and overlap prevention include the buffer.

Example fictional request test (only after enabling the development endpoint):

```sh
TEST_DATE="$(date -d 'next Tuesday' +%F)"
curl -i -X POST \
  -H 'Origin: https://eringlenwellness.ca' \
  -H 'Content-Type: application/json' \
  https://api.eringlenwellness.ca/api/v1/appointment-requests \
  --data "{\"name\":\"Alex Example\",\"email\":\"alex@example.invalid\",\"phone\":\"647-555-0100\",\"date\":\"$TEST_DATE\",\"time\":\"10:00\",\"serviceId\":\"swedish-massage\",\"durationMinutes\":30}"
```

The response contains `requestId`. Use it for the staff confirmation/rejection route after securely loading the staff token:

```sh
curl -i -X PATCH \
  -H 'Origin: https://eringlenwellness.ca' \
  -H "Authorization: Bearer $STAFF_API_TOKEN" \
  -H 'Content-Type: application/json' \
  "https://api.eringlenwellness.ca/api/v1/staff/appointment-requests/REQUEST_ID" \
  --data '{"status":"confirmed"}'
```

## 5. Automated tests

With Node.js 22+:

```sh
cd backend
npm ci
npm test
```

Tests use fictional appointment data; most use a fake database, while the PGlite integration test applies the real migrations and verifies concurrent overlap protection without requiring a PostgreSQL server.

## Run locally with embedded PostgreSQL in memory

The Node.js API uses PostgreSQL-specific SQL, so H2 is not a compatible database for this backend. Use PGlite instead: it embeds PostgreSQL in the Node process, uses the same SQL migrations (including overlap protection), requires no database server/container, and starts with an empty database every time.

On Ubuntu, from the `backend` directory:

```sh
cd ~/website/website/backend
npm ci
npm run start:memory
```

This binds the API to `127.0.0.1:3000` and allows only the local development frontend origin `http://localhost:8000`. In a second terminal, start a loopback-only static server from the repository root:

```sh
cd ~/website/website
python3 -m http.server 8000 --bind 127.0.0.1
```

Open `http://localhost:8000` in a browser. The booking script detects localhost and uses the local API automatically. Since booking is disabled by default, the form displays that it is unavailable. To enable fictional local booking tests, stop the API with Ctrl+C, then restart it with a temporary staff token:

```sh
STAFF_API_TOKEN="$(openssl rand -hex 32)" \
ENABLE_BOOKING_REQUESTS=true \
npm run start:memory
```

In another terminal, verify the local API:

```sh
curl -i http://127.0.0.1:3000/health
curl -i -H 'Origin: http://localhost:8000' \
  'http://127.0.0.1:3000/api/v1/booking-status'
curl -i -H 'Origin: http://localhost:8000' \
  'http://127.0.0.1:3000/api/v1/availability?date=2030-01-15&serviceId=swedish-massage&durationMinutes=60'
```

Each restart discards all local appointments and reruns the migration against a fresh in-memory PostgreSQL database. This mode is for single-process local development only; it is not persistent and should not be used by Compose, the Cloudflare Tunnel, or production. Normal `docker compose up` continues to use the persistent PostgreSQL service.

### Full fictional portal test setup

For a complete local-only flow, run the API from `backend` with a temporary encryption key, booking enabled, and the development seed users. On Windows PowerShell:

```powershell
$env:FRONTEND_ORIGIN = "http://localhost:8080"
$env:ENABLE_CLINICAL_FEATURES = "true"
$env:CLINICAL_DATA_ENCRYPTION_KEY = node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))"
$env:ENABLE_BOOKING_REQUESTS = "true"
$env:STAFF_API_TOKEN = node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))"
$env:DEV_SEED_USERS = "true"
npm run start:memory
```

On macOS/Linux, generate keys in the shell before starting the API:

```sh
export FRONTEND_ORIGIN=http://localhost:8080
export ENABLE_CLINICAL_FEATURES=true
export CLINICAL_DATA_ENCRYPTION_KEY="$(openssl rand -base64 32)"
export ENABLE_BOOKING_REQUESTS=true
export STAFF_API_TOKEN="$(openssl rand -hex 32)"
export DEV_SEED_USERS=true
npm run start:memory
```

This mode seeds a fictional confirmed appointment and two accounts: `patient@example.invalid` and `therapist@example.invalid`. Both use passwordless sign-in; there are no passwords. Request sign-in links on the portal pages. Because this local mode has no SMTP, the API prints each link and notification to its terminal in a clearly marked development-only mail sink. The patient portal link signs in the patient; the therapist portal link signs in the therapist. Use the seeded appointment to submit intake and consent, then sign in as the therapist to review them, complete the appointment, add a SOAP note, create an invoice, record a payment, and download the receipt.

The seed flag is rejected unless the API runs in development with PGlite bound to localhost. **Never enable this mail sink or seed flag on a public/shared server.** Restarting the in-memory API deletes all seeded and test data and creates a new database; generate a new encryption key for each clean run.

## 6. Remaining work and limitations

The delivered features are a development implementation, not a production-ready clinic management system:

- MFA, stronger identity proofing/account recovery, and a durable notification outbox with retry/monitoring.
- Appointment cancellation/rescheduling workflows, business-hours administration, and a refund/credit-memo PDF.
- Production privacy/compliance review, retention and deletion policies, encrypted off-device backups, restore drills, incident response, and monitoring.

The patient portal links verified accounts to guest appointment records by email address; this is not strong identity proofing. Do not use real patient or clinical information until a qualified privacy/security/legal review has assessed authentication, authorization, hosting, encryption/key management, audit, retention, backup, and applicable regulatory obligations. This code does not establish PHIPA compliance.

## Troubleshooting

- **Compose says `POSTGRES_PASSWORD` is missing:** create `.env` from `.env.example` and set a non-empty password.
- **API migration fails on `btree_gist`:** inspect `docker compose logs --tail=100 api db`; the PostgreSQL role must be allowed to create the required extension (the supplied Compose database user is initialized by the official PostgreSQL image).
- **Health returns 503:** run `docker compose logs --tail=100 db api` and confirm PostgreSQL is healthy.
- **PGlite is rejected:** use `npm run start:memory` only outside production; the in-memory mode explicitly refuses `NODE_ENV=production`.
- **API returns 403:** send the exact approved Origin header; check the configured `FRONTEND_ORIGIN`.
- **Booking POST returns 503:** confirm `ENABLE_BOOKING_REQUESTS=true` in the Compose environment and recreate the API. It defaults to disabled.
- **Booking POST returns 409:** the slot has been requested/confirmed or is outside configured availability; refresh availability and choose another slot.
- **Staff endpoints return 401/503:** check the Bearer token and ensure `STAFF_API_TOKEN` is configured in the API container.
- **Tunnel returns 502/1033:** confirm the connector is healthy and its origin URL uses the configured host port (`localhost:3000` by default, or `localhost:3001` when `API_HOST_PORT=3001`).
- **Portal sign-in link is not delivered:** check that `SMTP_HOST`/`SMTP_FROM` and optional SMTP credentials are set in `.env`, then inspect API logs. If SMTP is unset, a login link is intentionally not exposed in the browser or API response.
- **Portal endpoints return 503:** verify `ENABLE_CLINICAL_FEATURES=true`, a valid Base64-encoded 32-byte `CLINICAL_DATA_ENCRYPTION_KEY`, and that the API was recreated after editing `.env`.
- **Encrypted records cannot be read after restart:** ensure the same `CLINICAL_DATA_ENCRYPTION_KEY` is configured. Back up this key separately; changing it requires a deliberate data re-encryption migration.
- **Stop without deleting database data:** `docker compose --profile tunnel down`. Do not use `docker compose down -v` unless you intentionally want to permanently delete the database volume.
