# Chat history: ErinGlen Wellness backend

This file summarizes the decisions, implementation, troubleshooting, and current status from the backend setup conversation. It is a project handoff summary, not a verbatim transcript. No passwords, tunnel tokens, or other credentials are included.

## Project goal and requirements

The project is an existing ErinGlen Wellness website hosted on Cloudflare Pages, with HTML, CSS, and vanilla JavaScript. The requested backend direction was:

- Keep the existing Cloudflare Pages website intact.
- Run a Node.js/Fastify API on an Ubuntu host using Docker Compose.
- Use PostgreSQL with persistent storage, not exposed to the public internet.
- Publish the API at `api.eringlenwellness.ca` through Cloudflare Tunnel.
- Configure frontend-origin restrictions and a health endpoint.
- Use environment variables and prepare for future Google Calendar integration.
- Use fictional development data.
- Provide project structure, deployment/connectivity instructions, and troubleshooting.
- Implement in milestones and include verification steps.

## Initial implementation delivered

The first milestone added a separate backend without connecting or changing the existing website forms:

- `backend/src/server.js`: Fastify server, exact HTTPS frontend-origin configuration, CORS, `/health`, and fictional read-only `/api/v1/demo`.
- `backend/package.json` and `backend/package-lock.json`: dependencies and locked versions.
- `backend/Dockerfile` and `backend/.dockerignore`: container build files.
- `compose.yaml`: PostgreSQL, API, private persistent database volume/network, and optional `cloudflared` profile.
- `.env.example` and `.gitignore`: environment template and local secret exclusions.
- `backend/test/server.test.js`: API, health, and origin-policy tests.
- `backend/scripts/check-api.sh`: public connectivity checks.
- `BACKEND_SETUP.md`: Ubuntu deployment, Tunnel setup, verification, and troubleshooting instructions.

The API health route in this backend is `GET /health`. The demo route is `GET /api/v1/demo`. Google Calendar variables are placeholders only; Calendar authorization or event creation is not implemented.

The first milestone tests passed: 4 tests passed, including healthy/unavailable database behavior, accepted/rejected origins, fictional demo output, and invalid origin configuration. `git diff --check` also passed. Docker was unavailable in the original Windows workspace, so the Docker Compose deployment was not tested there.

## Ubuntu deployment troubleshooting

The user copied code to an Ubuntu machine and initially ran Compose from a `backend` subdirectory with a different configuration. That running configuration used image `node:24-bookworm-slim`, container name `eringlen-api`, port `3001`, and a bind mount. It did not match the repository Compose setup, so its ports and route behavior differed from the backend in this workspace.

Issues resolved in the conversation:

1. A request to `127.0.0.1:3001` initially failed because the first observed container had no published port.
2. The user's Compose output later showed host port `3001` mapped to container port `3001`. We clarified that host/container ports must align with the app's listening port, unless the app is explicitly configured to listen on another port.
3. Compose required a non-empty `POSTGRES_PASSWORD`. The user was advised to copy `.env.example` to `.env`, generate a password, and set it locally without sharing or committing it.
4. The user stopped the stale `eringlen-api` container by its specific container ID. A later Compose build succeeded; a Buildx warning was non-fatal.
5. The user found that their Ubuntu server registered `GET /api/health`, but requests to it returned 404. The matching `GET /health` request with the allowed Origin returned HTTP 200 and `{"status":"ok","database":"connected"}`. This confirmed a route-name mismatch, not a database or connectivity failure.

The user's working repository path on Ubuntu was identified as:

```text
~/website/website
```

Commands should be run from the repository root containing `compose.yaml`, rather than the `backend` directory, when using the root Compose setup.

## Cloudflare Tunnel setup and verification

The user showed the Cloudflare dashboard's Tunnels page. A tunnel named `eringlen-ubuntu` already existed and was Healthy, but had no route. We clarified that there was no need to create a second tunnel.

The user then chose **Published application** in the add-route dialog and successfully added:

```text
api.eringlenwellness.ca
```

Because `cloudflared` runs directly on Ubuntu (not as a Compose container), the correct tunnel origin target for the user's active deployment is:

```text
http://localhost:3001
```

This target relies on the API being published on Ubuntu's loopback interface at port `3001`. For the Compose setup in this repository, the configured API port defaults to loopback host port `3000`, with the app listening on container port `3000`; use the actual deployed host mapping when configuring a host-installed `cloudflared`.

The user verified the live API through Cloudflare:

- `https://api.eringlenwellness.ca/health` returned HTTP 200 and `{"status":"ok","database":"connected"}`.
- `https://api.eringlenwellness.ca/api/v1/demo`, with `Origin: https://eringlenwellness.ca`, returned HTTP 200 with fictional data.
- The same demo route with `Origin: https://not-approved.example` returned HTTP 403.

These results verify the user's active public tunnel/API path and the implemented Origin check for the observed requests. They do not constitute user authentication: non-browser clients can forge an Origin header.

## Scope at the initial infrastructure stage

The backend is still an infrastructure foundation, not a complete clinic-management system:

- No appointment request or booking persistence workflow is implemented.
- No client records or health-history submission APIs are implemented.
- No frontend forms are connected to the backend.
- Google Calendar integration is not implemented.
- No authentication/authorization system is present.

Recommended order discussed:

1. Commit and push a reviewed, known-good project checkpoint.
2. Design a minimal appointment-request data model, initially treating submissions as requests rather than confirmed bookings.
3. Add database migrations, server-side validation, abuse protections, and tests using fictional data.
4. Connect and test the website appointment form against the API.
5. Design staff approval and conflict handling before adding Calendar integration.
6. Before accepting real client or health data, address authentication/authorization, privacy and retention requirements, backups/restoration, monitoring, and security review.

Do not use the demo foundation to collect real client or health-history information until the appropriate safeguards have been designed and implemented.

## Scheduling milestone started

The first development milestone from `eringlen_prompt.txt` is now implemented in the repository:

- The existing appointment form calls the Fastify API for services, Toronto-time availability, and request submission.
- PostgreSQL migrations seed placeholder services, one development therapist, weekly hours, and a 15-minute service buffer.
- Appointment requests enter `pending`; a temporary staff-only Bearer token endpoint lists and confirms/rejects them.
- A database exclusion constraint prevents overlapping pending/confirmed appointments; pending requests expire after 24 hours.
- Public request creation is disabled by default, unknown form fields are rejected, requests are rate-limited, and no free-text clinical notes are collected.
- The Ubuntu deployment and manual Cloudflare Pages upload have not been performed for this milestone.

Backend tests and JavaScript syntax checks passed in the Windows workspace. Docker/PostgreSQL are unavailable there, so the SQL migration and Compose deployment still need validation on Ubuntu with fictional data.

## Expanded clinic-management development

The project subsequently expanded from scheduling into account-based patient and therapist portals:

- Added Google OAuth/calendar integration with selected-calendar free/busy checks, generic event creation, encrypted refresh tokens, and scheduling conflict rechecks.
- Added passwordless account registration/sign-in links, one-time email verification, hashed session tokens, HttpOnly cookies, and patient/therapist/admin role checks. Therapist/admin accounts are provisioned by a backend script.
- Added patient appointment access, encrypted intake and consent forms, therapist review, and completion workflow. Verified patient accounts are linked to guest appointments by exact email match; this is not strong identity proofing.
- Added encrypted SOAP drafts, explicit signing, immutable signed notes, and append-only amendments.
- Added manual invoice/payment/refund recording and PDF receipts. No card processor, insurer adjudication, credit-memo PDF, or automatic billing is included.
- Added optional SMTP for sign-in links and generic appointment, form-submission, payment, and refund notifications. Delivery is best-effort; there is no durable outbox/retry worker.
- Added clinical feature gating and AES-256-GCM application-level encryption, configured through environment variables. The encryption key must be backed up separately from the database.
- Added patient and therapist static portal pages while preserving the existing Cloudflare Pages site and backend deployment architecture.
- Added deployment setup and troubleshooting notes, including SMTP, clinical encryption key, feature gates, and therapist/admin provisioning. The PGlite memory-start command is now cross-platform.

Verification in the Windows workspace: the full backend suite passed (19 tests), syntax checks and `git diff --check` passed, and the in-memory PGlite API returned HTTP 200 on `/health` and the expected disabled status for booking. The local smoke-test process was stopped afterward. Google OAuth, real SMTP delivery, Compose/PostgreSQL deployment, and Cloudflare production deployment were not tested as part of this milestone.

Use fictional data only. This work is not PHIPA compliance certification or production authorization. Before real patient information is considered, complete independent privacy/security/legal review, account identity and recovery review, MFA planning, retention/deletion controls, secure backup and restore drills, monitoring, and operational procedures.
