# Clinic queue

Requires Node.js 20+, npm, and PostgreSQL. Start the included development database and app from PowerShell:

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

Open [http://localhost:3000](http://localhost:3000). The dashboard combines patient check-in, live ticket status, and PIN-protected staff controls. Staff can view submitted contact details, call or skip patients, and assign or clear high-priority status. There is also a token-only TV display at `/display`, a configurable rush-hour simulator, historical wait ranges, late-arrival handling, offline staff-action queuing, and optional browser push alerts for leave time or when a token is called.

### Background notifications on the laptop

To enable browser push on the laptop's `localhost` URL, set the development environment variables above and run `.\start-local.ps1` from `server` instead of `npm start`. The script creates and reuses a local VAPID key pair in the ignored `server/.env.local` file. Open `http://localhost:3000` on the laptop and opt in to call alerts at check-in. The phone's `http://<LAN-IP>:3000` URL is still HTTP and cannot receive background push; phones need the app hosted over HTTPS.

### Patient phones on the same Wi-Fi

For a local trial, patients can open `http://<front-desk-computer-LAN-IP>:3000` on their own phones while connected to the clinic Wi-Fi. Open the front-desk dashboard using that same LAN address so its check-in QR code also points to a reachable URL. Each device keeps its own active ticket; the server stores the shared queue for staff to manage. If phones cannot connect, Windows Firewall may need to allow Node.js on the Private network. This local HTTP setup is for testing only; browser push notifications require HTTPS (localhost is allowed for development), so they will not work from a phone using the LAN HTTP address.

Patient queue records are created by actual check-ins; no fake queue entries are preloaded. Simulator data stays in the browser and is not written to the live queue.

See [FEATURES_AND_WORKFLOW.md](./FEATURES_AND_WORKFLOW.md) for the complete feature list, configuration reference, push-alert setup, workflow, and production notes.

Production startup requires an explicit non-default `STAFF_PIN` and `CLINIC_TIMEZONE`. The default PIN is development-only. A correct PIN can still unlock staff access when another client on the same IP has triggered the failed-PIN lockout.

Run the integration tests with PostgreSQL running and `DATABASE_URL` set:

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

Measured locally on 2026-12-27: **500/500 clients subscribed and received the update; 0.00% delivery errors; update latency p50 35.5 ms, p95 43.0 ms, max 43.9 ms; action API response 45.1 ms.** The script removes its temporary clinic after the run. These are local single-server results, not a Render or production capacity guarantee.

## Public demo

The 19-second walkthrough was recorded locally with synthetic data; it is not publicly hosted. Render deployment and a public demo URL are on hold pending paid-hosting approval. Do not use this local development server for real patient data.
