# Pulse Clinic Queue — Features and Workflow

Pulse is a live clinic queue with patient check-in, a PIN-protected staff console, and a token-only waiting-room display. Queue contents come from check-ins stored in PostgreSQL; the rush-hour simulator is the only feature that generates sample arrivals, and it runs locally in the browser without changing live data.

## Recent feature updates

- Removed the travel-time input and leave-time alert option from patient check-in. Patient notifications are specifically for when staff calls that patient's token.
- Added a dismissible, ticket-specific **“It’s your turn!”** popup and optional browser push call alerts. Push can reach a supported device while the site is closed when HTTPS, browser permission, and VAPID settings are configured.
- Kept **Finish visit** and **Call next patient** as separate staff actions, with stale-action checks and safe retry handling.
- Added a Render deployment guide below. The code has not yet been deployed to Render, so a public app URL is not available.

## Patient experience

- Check in with a name and optional phone number; receive a daily token and live status.
- See the number of waiting patients ahead and a wait range based on completed visits. The forecast uses recent visits from the same hour when there is enough history, otherwise recent clinic history. With no history, the app does not invent an estimate.
- When this ticket is called, see a prominent, dismissible **“It’s your turn!”** popup telling you to come to the front desk. It is based on the patient’s ticket-specific live update and also appears if the patient opens the dashboard while already called.
- Separately opt in to a browser push notification for when staff calls your token. With browser permission, HTTPS, and clinic VAPID configuration, the notification can arrive while the website is closed. It contains the token number but no patient name or phone number. Without those requirements, the in-app popup still works while the dashboard is open and connected.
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

## Screens and implementation reference

### Screens and controls

| Screen | What it provides |
| --- | --- |
| `/` — clinic dashboard | Patient check-in and personal ticket; live “now serving” summary; a staff-only patient list and search; PIN-protected staff actions; a QR code that opens check-in on the current host; and the staff-only queue simulator. |
| `/display` — waiting-room screen | Current token, next token, waiting count, connection state, and optional spoken call announcements. It never receives patient names or phone numbers. |

The dashboard is a single React page with section links for Patient, Queue, Staff Desk, and TV Display. Its layout switches to two columns on tablet-sized screens and a single column on narrow phones. The display is a separate route with its own layout.

The patient call-up popup is triggered by the current ticket’s `ticket:update` event, or by the ticket status loaded on page open. Other patients do not receive it because each browser subscribes only to its own ticket room. It clears when that ticket leaves the called state or the patient dismisses it. Push call-up alerts are sent by the server to the opted-in browser subscription when staff calls the ticket; the service worker displays the notification even if the site is closed.

### Application architecture

- **Client:** React 18 and Vite build the browser app. The production bundle is served by the Express server. Socket.IO supplies live queue, ticket, and display updates.
- **Server:** Express handles HTTP routes, validation, staff PIN checks, push scheduling, and queue commands. PostgreSQL is the source of truth; the server builds queue snapshots from stored records.
- **Database:** `clinics` identifies a clinic; `queues` holds one daily token counter per clinic and date; `tokens` stores each check-in, status, priority, wait estimates, and optional alert subscription and delivery state; `staff_commands` records command IDs and results for safe retries. Schema setup runs at server startup.
- **No preloaded patients:** Real queue entries are created by patient check-in and stored in PostgreSQL. The rush-hour simulator creates generated patients only in browser memory.

### HTTP and live-update interfaces

| Interface | Access and purpose |
| --- | --- |
| `POST /api/tokens` | Public check-in; validates name and optional phone, allocates a daily number transactionally, and returns the same ticket when the request key is retried. |
| `GET /api/tokens/:id` | Loads the current status for a ticket ID. |
| `POST /api/tokens/:id/late` | Applies the one-time late adjustment to a waiting ticket. |
| `PUT /api/tokens/:id/push-subscription` | Saves a valid browser push subscription and the patient's separate call-alert opt-in when alerts are configured. |
| `GET /api/staff/queue` | Requires the staff PIN; returns patient details, queue order, and staff metrics. |
| `POST /api/staff/next`, `/api/staff/complete`, `/api/staff/skip` | Require the staff PIN and an expected-current-ticket ID; apply one explicit queue action. |
| `POST /api/staff/priority/:id` | Requires the staff PIN and expected prior priority state; sets or clears priority for a waiting ticket. |
| `GET /api/display` | Returns only token numbers and the waiting count for the public display. |
| `GET /api/clinic`, `GET /api/push/key` | Return clinic date/timezone and optional push configuration for the client. |

Socket.IO uses separate clinic-scoped rooms for staff and display updates, plus a ticket-specific room for a patient. Staff must authenticate before joining the room that contains patient contact details. The display room receives only token-number snapshots. The client reconnects and resubscribes when its socket reconnects.

### Queue rules, persistence, and reliability

- Queue order is priority first, then token number adjusted by any late deferral. A late ticket remains waiting; it is not deleted or marked skipped.
- PostgreSQL transactions allocate numbers and serialize staff queue commands. A partial unique index enforces at most one called ticket per queue.
- Staff commands carry unique IDs and the expected current ticket. The server stores successful command results so retries are idempotent; stale commands return a conflict instead of silently advancing the queue.
- **Finish** marks the current visit done and leaves the next patient waiting. **Call next** is a separate action and is rejected while another visit is active. **Skip** marks the current ticket skipped and calls the next waiting ticket.
- Offline staff actions are stored in IndexedDB in creation order. The PIN is not stored. On reconnect, the app replays actions only after staff unlock; a timeout keeps the action available for retry, while a stale-action conflict is shown for staff review.
- Call-up push alerts are sent only for a patient who opted in. Successful delivery is recorded so retries do not repeatedly notify; failed attempts are retried while the ticket remains called. The in-app popup is the fallback when push is unavailable.
- The service worker caches the app shell and built assets for reopening the interface. Queue data, check-ins, and staff changes still require a server connection.

### Wait estimates and reporting

The server samples up to 500 completed visits from the previous 30 days. When the configured minimum number of visits for the current hour is available, it uses that hour’s history; otherwise it uses recent clinic history. The lower and upper wait range use the 25th and 75th percentiles of visit duration multiplied by the patient’s position, including the active visit. With no completed-visit history, it displays no estimate rather than inventing one.

When a ticket is called, the server records its actual arrival-to-call wait. The staff dashboard reports today’s completed visits, average visit duration from the recent-history sample, and average absolute estimate error separately for on-time and late-adjusted tickets. The simulator compares FIFO and priority-first ordering using configurable arrivals, priority share, service-time bounds, and an optional repeatable random seed; it does not write simulated data to the database.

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

Push requires HTTPS in real deployments (localhost is allowed for development), browser notification permission, a supported browser/device, and all three VAPID settings. An HTTP site opened from a phone using a LAN IP does not qualify as a secure context, so push will not work in that local-network setup. Generate a key pair from the server folder with:

```powershell
node -e "console.log(require('web-push').generateVAPIDKeys())"
```

Keep the private key secret. Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (a `mailto:` address or site URL) in the server environment before starting it. Without these settings, the call-up push opt-in is not shown. At check-in, patients can opt in to a call-up notification; no travel-time input is required.

For laptop-only local testing on `http://localhost`, [start-local.ps1](./server/start-local.ps1) creates and reuses an ignored development key pair. Use real VAPID settings and HTTPS for deployment; the local key pair does not make an HTTP LAN address secure for phones.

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
| `MAX_TRAVEL_MINUTES` | `720` | Upper bound for travel-time values sent by legacy API clients; not shown in the patient check-in UI |
| `LATE_QUEUE_SHIFT` | `3` | Number of queue places to move a late ticket back |
| `FORECAST_HOURLY_MIN_SAMPLES` | `5` | Same-hour history required before using hourly estimates |
| `PIN_FAILURE_LIMIT` | `5` | Failed PIN attempts before lockout |
| `PIN_LOCKOUT_MS` | `900000` | Lockout duration in milliseconds |
| `JOIN_LIMIT_PER_MINUTE` | `30` | Check-ins allowed per IP per minute |
| `PUSH_INTERVAL_MS` | `30000` | Push-alert evaluation and retry interval |
| `QUEUE_REFRESH_INTERVAL_MS` | `30000` | Background queue refresh interval |
| `VAPID_PUBLIC_KEY` | unset | Public key for browser push |
| `VAPID_PRIVATE_KEY` | unset | Secret key for browser push |
| `VAPID_SUBJECT` | unset | Push service contact (`mailto:` or URL) |

## Render deployment architecture

Deploy the project as one Render **Web Service**, not a Static Site. The service builds the React/Vite frontend into `client/dist`; the Express server serves that frontend and handles the API and Socket.IO connections. Attach a Render PostgreSQL database and configure its internal connection URL as `DATABASE_URL`. PostgreSQL remains the shared source of truth, so phones, staff computers, and the waiting-room display must all use the same deployed HTTPS app URL to share live queue updates.

Leave Render's repository root directory blank and use these commands:

```text
Build command: npm install --prefix client && npm install --prefix server && npm run build --prefix client
Start command: npm start --prefix server
```

Configure these variables in the Render service environment:

| Variable | Configuration |
| --- | --- |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Render PostgreSQL internal connection URL |
| `STAFF_PIN` | Strong, non-default staff PIN |
| `CLINIC_TIMEZONE` | Clinic IANA timezone, such as `Asia/Kolkata` |
| `VAPID_PUBLIC_KEY` | Optional; required for browser push |
| `VAPID_PRIVATE_KEY` | Optional secret; required for browser push |
| `VAPID_SUBJECT` | Optional push contact, such as `mailto:you@example.com` |

Render supplies `PORT`. Keep the VAPID private key out of the repository and enter it only in Render's environment settings. For mobile background notifications, configure all three VAPID variables and use Render's HTTPS URL. The Render deployment itself must be created before that public URL exists.

## Tests

With PostgreSQL running and `DATABASE_URL` set, run `npm test` in `server/`. The integration tests use a temporary clinic and clean it up afterward. They cover concurrent check-ins, idempotent retries, simultaneous call-next requests, offline replay conflicts, timezone-based queue dates, separate forecast errors, priority controls, call-alert opt-in storage, PIN lockout recovery, and production configuration guards.

## Production notes

Use HTTPS, a strong staff PIN, a production PostgreSQL account, and a shared rate limiter if running multiple server instances. The shared PIN does not provide individual staff accounts or audit attribution. Queue priority is an operational control and does not replace clinical triage.
