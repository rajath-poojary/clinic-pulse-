# Pulse Clinic Queue — Features and Workflow

Pulse is a live clinic queue with patient check-in, a PIN-protected staff console, and a token-only waiting-room display. Queue contents come from check-ins stored in PostgreSQL; the rush-hour simulator is the only feature that generates sample arrivals, and it runs locally in the browser without changing live data.

## Patient experience

- Check in with a name and optional phone number; receive a daily token and live status.
- See the number of waiting patients ahead and a wait range based on completed visits. The forecast uses recent visits from the same hour when there is enough history, otherwise recent clinic history. With no history, the app does not invent an estimate.
- Select a travel time and opt in to a browser push alert for when it is time to leave. This feature is available only when the clinic has configured VAPID push keys and the browser supports push notifications.
- Mark that you are running late once. The clinic's configured queue shift moves the ticket back without deleting or skipping it.
- Keep the ticket on the same browser across refreshes, or check in from the QR code on the front-desk dashboard.

## Staff console

Unlock the dashboard with the configured staff PIN. Staff can see patient names and optional phone numbers, search the waiting list, call the next patient, finish the current visit without automatically calling another patient, skip the current patient, and set or clear high-priority status. After finishing, the completed ticket clears from the staff browser; the patient’s device keeps its completion confirmation, and the record remains saved for history. If another patient is waiting, **Call next patient** becomes available so staff can start that visit explicitly. On phones, use the **QUEUE** header link to jump directly to the waiting list. New check-ins remain in the waiting queue while another patient is being seen. Priority is a queue flag, not an automated medical assessment or an assignment to a particular staff member.

Staff also see daily completions, visit averages, and separate forecast-error averages for regular and late-adjusted tickets. The dashboard updates over Socket.IO; staff, display, and individual patient updates use separate clinic-scoped rooms. Public display messages contain token numbers only.

### Safe queue actions

Call-next, finish, and skip commands include the currently called token ID and a unique command ID. The server locks the clinic's queue while applying each command, rejects stale actions with HTTP 409, and records completed commands so a retry cannot repeat the action. Call next is disabled while a visit is active; staff must finish or skip that patient first. Finishing marks the current ticket done but leaves the next patient waiting until staff calls them. If Finish is queued offline, staff can queue one Call next behind it; the outbox replays them in order, and stale actions still require review. Priority changes send the desired state and expected prior state rather than blindly toggling.

Failed staff PIN checks are rate-limited per IP and temporarily locked out. A correct PIN still unlocks the desk during that lockout, so another person on the same Wi-Fi cannot lock out staff who know the PIN. Check-in requests also have an in-memory per-IP rate limit. For multiple server instances or production use, replace in-memory limits with a shared rate limiter.

### Offline front desk

When the network drops, staff actions are saved in browser IndexedDB and shown as pending; the PIN is not saved. After staff unlock and reconnect, actions replay with their original command IDs and expected queue state. Pending actions can be manually retried; a request timeout leaves the action saved and releases the sync lock for another attempt. If two offline **Call next** actions have the same expected patient, the first may apply and the second is rejected as stale; it remains visible for staff to review and discard rather than silently calling another patient. The shell is cached for reopening the app, but live queue data and patient check-ins still require a connection.

## Waiting-room TV and voice

Open `/display` on the waiting-room screen. It shows the current and next token numbers without patient names or contact details, and announces a newly called token using the browser's speech synthesis when enabled. The display uses its own clinic room and receives updates without reloading.

## Rush-hour simulator

Staff can compare first-in/first-out with priority-first triage using a configurable number of simulated arrivals, arrival rate, priority share, service-time bounds, and optional random seed. Results include average and longest waits. Simulated people are generated in memory and never appear in the clinic queue or database.

## Queue and estimate workflow

1. A patient submits a check-in. The server allocates the next daily number inside a database transaction using the configured clinic timezone. A retry with the same request key returns the existing ticket.
2. The server calculates queue order and positions once for a snapshot, including priority and late-arrival adjustments. It emits that snapshot to the clinic's staff room, token-only display snapshot to the display room, and a ticket update to each patient's ticket room.
3. The patient subscribes to only their ticket updates. Staff PIN authentication is required to join the room containing contact details.
4. Wait ranges are computed from recent completed visits and stored with the ticket. When staff calls the patient, the server records actual arrival-to-call wait for later forecast accuracy reporting.
5. The queue row lock and expected-current-token check ensure concurrent call-next requests cannot silently advance past the intended patient.

The schema includes a partial unique index for one called patient per queue, an index for waiting order including late adjustments, and a queue/date index for completed visits.

## Setup

Requires Node.js 20+, npm, and PostgreSQL. For local development, the repository includes a Docker Compose PostgreSQL service:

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

Open `http://localhost:3000`. Set `CLINIC_ID` to isolate another clinic; the server creates a missing clinic record at startup. `CLINIC_NAME` optionally sets or updates that record's name. The server applies schema changes on startup.

### Optional push alerts

Push requires HTTPS in real deployments (localhost is allowed for development) and all three VAPID settings. Generate a key pair from the server folder with:

```powershell
node -e "console.log(require('web-push').generateVAPIDKeys())"
```

Keep the private key secret. Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (a `mailto:` address or site URL) in the server environment before starting it. Without these settings, the push opt-in is not shown.

### Server configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://postgres:dev@localhost:5432/queue` | PostgreSQL connection |
| `STAFF_PIN` | `1234` in development | Shared staff PIN; production refuses the default or a missing PIN |
| `CLINIC_ID` | `1` | Clinic whose queue this server instance serves |
| `CLINIC_NAME` | unset | Optional name for the configured clinic record |
| `CLINIC_TIMEZONE` | `UTC` in development | IANA timezone for daily queues, forecasts, and displayed clinic time; required in production |
| `NODE_ENV` | `development` | Set to `production` for deployment; enables production configuration checks |
| `PORT` | `3000` | HTTP port |
| `MAX_TRAVEL_MINUTES` | `720` | Upper bound for patient travel-time input |
| `LATE_QUEUE_SHIFT` | `3` | Number of queue places to move a late ticket back |
| `FORECAST_HOURLY_MIN_SAMPLES` | `5` | Same-hour history required before using hourly estimates |
| `PIN_FAILURE_LIMIT` | `5` | Failed PIN attempts before lockout |
| `PIN_LOCKOUT_MS` | `900000` | Lockout duration in milliseconds |
| `JOIN_LIMIT_PER_MINUTE` | `30` | Check-ins allowed per IP per minute |
| `PUSH_INTERVAL_MS` | `30000` | Leave-alert evaluation interval |
| `QUEUE_REFRESH_INTERVAL_MS` | `30000` | Background queue refresh interval |
| `VAPID_PUBLIC_KEY` | unset | Public key for browser push |
| `VAPID_PRIVATE_KEY` | unset | Secret key for browser push |
| `VAPID_SUBJECT` | unset | Push service contact (`mailto:` or URL) |

## Tests

With PostgreSQL running and `DATABASE_URL` set, run `npm test` in `server/`. The integration tests use a temporary clinic and clean it up afterward. They cover concurrent check-ins, idempotent retries, simultaneous call-next requests, offline replay conflicts, timezone-based queue dates, separate forecast errors, priority controls, PIN lockout recovery, and production configuration guards.

## Production notes

Use HTTPS, a strong staff PIN, a production PostgreSQL account, and a shared rate limiter if running multiple server instances. The shared PIN does not provide individual staff accounts or audit attribution. Queue priority is an operational control and does not replace clinical triage.
