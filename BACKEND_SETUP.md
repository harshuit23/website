# ErinGlen Wellness backend — Milestone 1

This milestone adds an independent Fastify service, PostgreSQL with persistent Docker storage, a read-only fictional demo endpoint, a database-aware health endpoint, and an optional Cloudflare Tunnel container. It does not change the existing Cloudflare Pages site or connect its forms to the API.

## Project structure

```text
backend/
  Dockerfile
  package.json
  src/server.js
  test/server.test.js
  scripts/check-api.sh
compose.yaml
.env.example
```

## 1. Configure and start the backend on Ubuntu

Run these commands from the repository directory:

```sh
cp .env.example .env
openssl rand -hex 32
```

Put the generated value in `.env` as `POSTGRES_PASSWORD`. Keep `.env` private; it is ignored by Git. Leave `FRONTEND_ORIGIN` set to `https://eringlenwellness.ca`, unless the approved production site origin is different.

Start PostgreSQL and the API:

```sh
docker compose up -d --build db api
docker compose ps
```

The API is bound to `127.0.0.1:3000` on the Ubuntu host. PostgreSQL has no published host port and is reachable only from the API over Docker's private `database` network. Database files persist in the `postgres_data` Docker volume.

Local verification:

```sh
curl -i http://127.0.0.1:3000/health
curl -i -H 'Origin: https://eringlenwellness.ca' http://127.0.0.1:3000/api/v1/demo
curl -i -H 'Origin: https://not-approved.example' http://127.0.0.1:3000/api/v1/demo
```

Expected: health returns HTTP 200 and `{"status":"ok","database":"connected"}`; demo returns HTTP 200 with fictional data; the unapproved Origin returns HTTP 403. `/health` is intentionally usable by container health checks without a browser Origin.

## 2. Configure Cloudflare Tunnel for `api.eringlenwellness.ca`

1. In Cloudflare Zero Trust, create a **remotely managed** tunnel for the Ubuntu host.
2. In the tunnel's **Public Hostnames** settings, add:
   - Subdomain: `api`
   - Domain: `eringlenwellness.ca`
   - Service type: `HTTP`
   - Service URL: `http://api:3000`
3. Copy the tunnel token into `CLOUDFLARE_TUNNEL_TOKEN` in the Ubuntu `.env`. Do not commit or share the token.
4. Start the optional tunnel container:

   ```sh
   docker compose --profile tunnel up -d cloudflared
   docker compose ps
   ```

`cloudflared` and the API share the Docker `edge` network; PostgreSQL is not attached to it. Do not create a public port-forward for PostgreSQL or the API. The API's host port binding is loopback-only for local verification.

## 3. Public connectivity check

From a machine with `curl`:

```sh
API_BASE_URL=https://api.eringlenwellness.ca sh backend/scripts/check-api.sh
```

Or run the two requests individually:

```sh
curl -i -H 'Origin: https://eringlenwellness.ca' https://api.eringlenwellness.ca/health
curl -i -H 'Origin: https://eringlenwellness.ca' https://api.eringlenwellness.ca/api/v1/demo
```

Check the negative origin case too; it should return 403:

```sh
curl -i -H 'Origin: https://not-approved.example' https://api.eringlenwellness.ca/api/v1/demo
```

## Origin policy and development data

Browser API requests must have the exact `FRONTEND_ORIGIN`; CORS also advertises only that origin. This is a browser-origin policy, **not user authentication**: non-browser clients can forge an Origin header. The API currently exposes only health and read-only demo routes; do not add real client, appointment, or health-history data until authentication, authorization, input validation, rate limiting, privacy, retention, and audit controls are designed. Use fictional data for development.

Google Calendar environment placeholders (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `GOOGLE_CALENDAR_ID`) are wired into the container configuration for a future integration. No Calendar credentials or integration behavior are included yet. Keep credentials server-side.

## Automated verification

With Node.js 22+ and dependencies installed in `backend/`:

```sh
cd backend
npm install
npm test
```

The tests cover database health success/failure, allowed and rejected origins, and fictional demo output. They use a fake database and do not require PostgreSQL.

## Troubleshooting

- **Compose says `POSTGRES_PASSWORD` is missing:** create `.env` from `.env.example` and set a generated password.
- **Database/API is unhealthy:** run `docker compose logs --tail=100 db api`; confirm the database has completed its health check and the password is consistent.
- **Local port 3000 is occupied:** set `API_HOST_PORT` in `.env` to a free port, then recreate the API with `docker compose up -d --force-recreate api`.
- **API returns 403:** send the exact configured `FRONTEND_ORIGIN`; scheme, hostname, and port must all match.
- **Public hostname does not resolve or returns 502/1033:** confirm the tunnel is connected, the public hostname's service is `http://api:3000`, and `cloudflared` and `api` are healthy on the `edge` network. Check `docker compose logs --tail=100 cloudflared api`.
- **Need to stop services:** `docker compose --profile tunnel down` stops containers but preserves PostgreSQL data in its named volume. Do not use `docker compose down -v` unless you intentionally want to permanently delete that data.
