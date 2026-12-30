# ErinGlen Wellness backend

## Current milestone: appointment requests

The backend now supports service listing, Toronto-time availability, guest appointment requests, and staff confirmation or rejection. Database migrations run automatically when the API starts.

The appointment form in `index.html` uses `appointment-booking.js` to call `https://api.eringlenwellness.ca`. Deploy both files with the existing Cloudflare Pages site when ready. The form only says a request is pending; there are no email notifications or automatic confirmations yet.

**Public booking is disabled by default.** Do not enable it for real patients until privacy, security, and operational requirements have been reviewed. The form sends name, email, phone, service, date, and time. It does not collect clinical notes. Development and testing must use fictional data.

## Project structure

```text
appointment-booking.js
backend/
  Dockerfile
  migrations/001_appointment_scheduling.sql
  src/pglite-database.js
  src/server.js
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

The database uses a PostgreSQL exclusion constraint to prevent overlapping pending or confirmed appointments even when requests arrive concurrently. Pending requests reserve their times for 24 hours; expired requests stop blocking availability. A request is not a confirmed appointment until staff accepts it. Staff decisions do not create Google Calendar events or send notifications yet.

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

## 6. Not implemented yet

This is the first scheduling milestone, not a production-ready clinic management system:

- Google Calendar OAuth, multi-calendar free/busy checks, and calendar event creation.
- Patient login, email verification, therapist accounts, sessions, MFA, and a staff dashboard.
- Email notifications, intake and consent forms, health records, SOAP notes, payments, and receipts.
- Cancellation, rescheduling, appointment cleanup policy UI, and business-hours management UI.
- Production privacy/compliance review, encrypted off-device backups, restore drills, and monitoring.

The staff bearer token is a temporary operator control only. CORS and Origin checks do not protect against non-browser clients that can forge the header. Do not use this milestone for real patient or clinical data until appropriate privacy, authentication, authorization, security, hosting, retention, backup, and regulatory controls have been reviewed.

## Troubleshooting

- **Compose says `POSTGRES_PASSWORD` is missing:** create `.env` from `.env.example` and set a non-empty password.
- **API migration fails on `btree_gist`:** inspect `docker compose logs --tail=100 api db`; the PostgreSQL role must be allowed to create the required extension (the supplied Compose database user is initialized by the official PostgreSQL image).
- **Health returns 503:** run `docker compose logs --tail=100 db api` and confirm PostgreSQL is healthy.
- **PGlite is rejected:** use `npm run start:memory` only outside production; the in-memory mode explicitly refuses `NODE_ENV=production`.
- **API returns 403:** send the exact approved Origin header; check the configured `FRONTEND_ORIGIN`.
- **Booking POST returns 503:** confirm `ENABLE_BOOKING_REQUESTS=true` in the Compose environment and recreate the API. It defaults to disabled.
- **Booking POST returns 409:** the slot has been requested/confirmed or is outside configured availability; refresh availability and choose another slot.
- **Staff endpoints return 401/503:** check the Bearer token and ensure `STAFF_API_TOKEN` is configured in the API container.
- **Tunnel returns 502/1033:** confirm the connector is healthy and its origin URL uses the correct host port (`localhost:3001` by default, `localhost:3001` if configured).
- **Stop without deleting database data:** `docker compose --profile tunnel down`. Do not use `docker compose down -v` unless you intentionally want to permanently delete the database volume.
