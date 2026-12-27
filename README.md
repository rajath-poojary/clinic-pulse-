# Pulse Clinic Queue

A real-time clinic queue with patient check-in, staff queue controls, and a token-only waiting-room display.

The complete, updated feature list, user workflows, system architecture, API reference, configuration, and Render deployment guide are documented in [FEATURES_AND_WORKFLOW.md](./FEATURES_AND_WORKFLOW.md).

## Run locally

Requires Node.js 20+, npm, Docker, and PostgreSQL. Start the included development database and app from PowerShell:

```powershell
docker compose up -d
cd client
npm install
npm run build
cd ..\server
npm install
$env:DATABASE_URL = "postgres://postgres:dev@localhost:5432/queue"
$env:STAFF_PIN = "replace-with-a-strong-pin"
$env:CLINIC_TIMEZONE = "Asia/Kolkata"
npm start
```

Open [http://localhost:3000](http://localhost:3000). For local laptop push testing, run `.\start-local.ps1` from `server` instead of `npm start`. The script creates and reuses a development VAPID key pair and loads an optional local `STAFF_PIN` from the ignored `server/.env.local` file. Without that entry, it uses the shell's `STAFF_PIN` or the development default. Phone background notifications require HTTPS.

## Tests

With PostgreSQL running and `DATABASE_URL` set:

```powershell
cd server
npm test
```

## Local load-test baseline

Run a repeatable 500-client Socket.IO update test against an isolated, temporary clinic:

```powershell
cd server
$env:DATABASE_URL = "postgres://postgres:dev@localhost:5432/queue"
npm run load -- 500
```

Measured locally on 2026-12-27: **500/500 clients subscribed and received the update; 0.00% delivery errors; update latency p50 35.5 ms, p95 43.0 ms, max 43.9 ms; action API response 45.1 ms.** This is a local single-server result, not a Render or production capacity guarantee.

## Deployment status

Render has been selected for hosting, but this repository has not yet been deployed and has no public app URL. The Render setup steps and required environment variables are in [FEATURES_AND_WORKFLOW.md](./FEATURES_AND_WORKFLOW.md). Do not use the local development server for real patient data.
