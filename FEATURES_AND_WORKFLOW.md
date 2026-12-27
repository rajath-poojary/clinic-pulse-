# Pulse Clinic Queue — Features and Workflow

Pulse is a live clinic queue with patient check-in, a PIN-protected staff console, and a token-only waiting-room display. Queue contents come from check-ins stored in PostgreSQL; the rush-hour simulator is the only feature that generates sample arrivals, and it runs locally in the browser without changing live data.

## Recent feature updates

- Removed the travel-time input and leave-time alert option from patient check-in. Patient notifications are specifically for when staff calls that patient's token.
- Added a dismissible, ticket-specific **“It’s your turn!”** popup and optional browser push call alerts. Push can reach a supported device while the site is closed when HTTPS, browser permission, and VAPID settings are configured.
- Kept **Finish visit** and **Call next patient** as separate staff actions, with stale-action checks and safe retry handling.
- Split patient check-in at `/` from PIN-protected staff operations at `/staff`; the privacy-conscious TV display remains at `/display`.
- Removed the timed lockout after incorrect staff PIN attempts. Production staff passphrases must be at least 12 characters.
- Added staff walk-ins, patient-initiated cancellation, repeat call alerts, undo-skip, and a PIN-protected daily report with privacy-safe CSV and print/PDF output.
- Added a PIN-protected queue reset that staff can use any time. It downloads a formatted Excel workbook for the active batch, keeps previous batches on the same clinic date for history, starts a new batch with token numbering at #1, and updates connected screens. The workbook includes patient names and phone numbers; handle it as private clinic data.
- Added a Render deployment guide below. The code has not yet been deployed to Render, so a public app URL is not available.

## Patient experience

- Check in with a name and optional phone number; receive a daily token and live status.
- See the number of waiting patients ahead and a wait range based on completed visits. The forecast uses recent visits from the same hour when there is enough history, otherwise recent clinic history. With no history, the app does not invent an estimate.
- When this ticket is called, see a prominent, dismissible **“It’s your turn!”** popup telling you to come to the front desk. It is based on the patient’s ticket-specific live update and also appears if the patient opens the dashboard while already called.
- Separately opt in to a browser push notification for when staff calls your token. With browser permission, HTTPS, and clinic VAPID configuration, the notification can arrive while the website is closed. It contains the token number but no patient name or phone number. Without those requirements, the in-app popup still works while the dashboard is open and connected.
- Mark that you are running late once. The clinic's configured queue shift moves the ticket back without deleting or skipping it.
- Cancel a waiting token after an explicit confirmation. Cancelled tickets leave the live queue and remain visible as cancelled on the patient's ticket; a called ticket cannot be cancelled.
- Keep the ticket on the same browser across refreshes, or check in from the QR code on the front-desk dashboard.

## Staff console

Open `/staff` and unlock the console with the configured staff passphrase. Staff can see patient names and optional phone numbers, search the waiting list, add walk-ins with optional phone numbers, call the next patient, finish the current visit without automatically calling another patient, skip or recall the current patient, undo a skip from today, and set or clear high-priority status. Walk-ins use the same transactional daily token counter and idempotent retry key as public check-ins. After finishing, the completed ticket clears from the staff console; the patient’s device keeps its completion confirmation, and the record remains saved for history. If another patient is waiting, **Call next patient** becomes available so staff can start that visit explicitly. On phones, use the **QUEUE** header link to jump directly to the waiting list. New check-ins remain in the waiting queue while another patient is being seen. Priority is a queue flag, not an automated medical assessment or an assignment to a particular staff member.

The PIN-protected **Daily report** lets staff select a clinic-local date and review check-ins, completed, skipped, cancelled, active, walk-in and priority totals, average wait, average completed-visit time, and busiest hour. Averages and busiest hour show “No data” when there are no qualifying visits/check-ins. The regular report CSV and print/PDF view contain token numbers and operational timestamps only—never names or phone numbers—and include the batch number so repeated token numbers are distinguishable. CSV token rows are ordered by check-in time across batches, and timestamps use `CLINIC_TIMEZONE`. The PIN-protected **Reset active queue** button is available any time: it downloads a formatted Excel workbook for the current batch, retains that batch for history, and starts the next batch on the same clinic date with token numbering reset to #1. The workbook keeps phone numbers as text and timestamps readable in clinic-local time. The end-of-batch action uses a command ID and expected date/batch check; a retry regenerates the same batch workbook without resetting twice. The Daily report screen continues to aggregate all batches from the selected date. Connected patient, staff, and display screens switch to the new empty batch. The dashboard and report refresh as the live queue changes. Staff, display, and individual patient updates use separate clinic-scoped rooms; public display messages contain token numbers only.

### Safe queue actions

Call-next, finish, skip, recall, and undo-skip commands include a unique command ID and expected queue state. The server locks the clinic's queue while applying each command, rejects stale actions with HTTP 409, and records completed commands so a retry cannot repeat the action. Recall repeats the ticket-room popup and opted-in push alert without changing status. Undo skip restores a skipped ticket from today to waiting while preserving its original ordering fields; it never marks that patient called. Call next is disabled while a visit is active; staff must finish or skip that patient first. Finishing marks the current ticket done but leaves the next patient waiting until staff calls them. If Finish is queued offline, staff can queue one Call next behind it; the outbox replays them in order, and stale actions still require review. Priority changes send the desired state and expected prior state rather than blindly toggling.

Incorrect staff passphrases are rejected without a timed lockout, so staff can retry immediately. Production requires a non-default passphrase of at least 12 characters. Because there is no timed lockout, use a strong production passphrase. The current shared passphrase does not provide individual staff accounts or audit attribution; named staff accounts are a future security improvement. Check-in requests also have an in-memory per-IP rate limit.

### Offline front desk

When the network drops, staff actions are saved in browser IndexedDB and shown as pending; the PIN is not saved. After staff unlock and reconnect, actions replay with their original command IDs and expected queue state. Pending actions can be manually retried; a request timeout leaves the action saved and releases the sync lock for another attempt. If two offline **Call next** actions have the same expected patient, the first may apply and the second is rejected as stale; it remains visible for staff to review and discard rather than silently calling another patient. The shell is cached for reopening the app, but live queue data and patient check-ins still require a connection.

## Waiting-room TV and voice

Open `/display` on the waiting-room screen. It shows the current and next token numbers without patient names or contact details, and announces a newly called token using the browser's speech synthesis when enabled. The display uses its own clinic room and receives updates without reloading.

## Rush-hour simulator

Staff can compare first-in/first-out with priority-first triage using a configurable number of simulated arrivals, arrival rate, priority share, service-time bounds, and optional random seed. Results include average and longest waits. Simulated people are generated in memory and never appear in the clinic queue or database.

## Queue and estimate workflow

1. A patient submits a check-in. The server allocates the next number inside a database transaction for the active clinic-date batch, using the configured clinic timezone. A retry with the same request key returns the existing ticket.
2. The server calculates queue order and positions once for a snapshot, including priority and late-arrival adjustments. It emits that snapshot to the clinic's staff room, token-only display snapshot to the display room, and a ticket update to each patient's ticket room.
3. The patient subscribes to only their ticket updates. Staff PIN authentication is required to join the room containing contact details.
4. Wait ranges are computed from recent completed visits and stored with the ticket. When staff calls the patient, the server records actual arrival-to-call wait for later forecast accuracy reporting.
5. The queue row lock and expected-current-token check ensure concurrent call-next requests cannot silently advance past the intended patient.

The schema includes a partial unique index for one called patient per queue, an index for waiting order including late adjustments, and queue/date/batch indexing for active queues and completed visits.

## Screens and implementation reference

### Screens and controls

| Screen | What it provides |
| --- | --- |
| `/` — patient check-in | Check-in form or personal ticket, status, queue position, call-up popup, and live public “now serving” summary. No staff queue, simulator, or staff controls are rendered. |
| `/staff` — staff console | PIN-protected live patient queue and search, queue actions, walk-in check-in, priority controls, daily report and private exports, metrics, check-in QR code, and queue simulator. No patient check-in form is rendered. |
| `/display` — waiting-room screen | Current token, next token, waiting count, connection state, and optional spoken call announcements. It never receives patient names or phone numbers. |

The React client serves separate patient (`/`) and staff (`/staff`) routes, plus the TV display (`/display`). The patient page links to the staff login without rendering staff queue data or controls. The staff page links back to patient check-in and contains queue, team, and simulator sections. Layouts switch to two columns on tablet-sized screens and a single column on narrow phones.

The patient call-up popup is triggered by the current ticket’s `ticket:update` event, a `ticket:recall` event, or by the ticket status loaded on page open. Other patients do not receive it because each browser subscribes only to its own ticket room. It clears when that ticket leaves the called state or the patient dismisses it. Push call-up alerts are sent by the server to the opted-in browser subscription when staff calls or recalls the ticket; the service worker displays the notification even if the site is closed.

### Application architecture

- **Client:** React 18 and Vite build the browser app. The production bundle is served by the Express server. Socket.IO supplies live queue, ticket, and display updates.
- **Server:** Express handles HTTP routes, validation, staff PIN checks, push scheduling, and queue commands. PostgreSQL is the source of truth; the server builds queue snapshots from stored records.
- **Database:** `clinics` identifies a clinic; `queues` holds a token counter for each clinic, date, and active batch; `tokens` stores each check-in, status, priority, walk-in flag, wait estimates, and optional alert subscription and delivery state; `staff_commands` records command IDs and results for safe retries. Schema setup runs at server startup and migrates existing databases, including the token status constraint and per-date batch uniqueness.
- **No preloaded patients:** Real queue entries are created by patient check-in and stored in PostgreSQL. The rush-hour simulator creates generated patients only in browser memory.

### HTTP and live-update interfaces

| Interface | Access and purpose |
| --- | --- |
| `POST /api/tokens` | Public check-in; validates name and optional phone, allocates a daily number transactionally, and returns the same ticket when the request key is retried. |
| `GET /api/tokens/:id` | Loads the current status for a ticket ID. |
| `POST /api/tokens/:id/cancel` | Cancels only a waiting ticket for the current clinic day; cancellation serializes with call-next. |
| `POST /api/tokens/:id/late` | Applies the one-time late adjustment to a waiting ticket. |
| `PUT /api/tokens/:id/push-subscription` | Saves a valid browser push subscription and the patient's separate call-alert opt-in when alerts are configured. |
| `GET /api/staff/queue` | Requires the staff PIN; returns patient details, queue order, and staff metrics. |
| `POST /api/staff/walk-ins` | Requires the staff PIN; creates a walk-in with the same transactional numbering and idempotency behavior as check-in. |
| `GET /api/staff/report?date=YYYY-MM-DD` | Requires the staff PIN in the `x-pin` header; returns only the selected clinic's date and token-number-only report fields. |
| `POST /api/staff/next`, `/api/staff/complete`, `/api/staff/skip`, `/api/staff/recall` | Require the staff PIN, command ID, and expected-current-ticket ID; apply or repeat one queue action. |
| `POST /api/staff/undo-skip/:id` | Requires the staff PIN, command ID, and expected `skipped` status; restores a skipped ticket from today to waiting. |
| `POST /api/staff/priority/:id` | Requires the staff PIN and expected prior priority state; sets or clears priority for a waiting ticket. |
| `GET /api/display` | Returns only token numbers and the waiting count for the public display. |
| `GET /api/clinic`, `GET /api/push/key` | Return clinic date/timezone and optional push configuration for the client. |

Socket.IO uses separate clinic-scoped rooms for staff and display updates, plus a ticket-specific room for a patient. Staff must authenticate before joining the room that contains patient contact details. The display room receives only token-number snapshots. The client reconnects and resubscribes when its socket reconnects.

### Queue rules, persistence, and reliability

- Queue order is priority first, then token number adjusted by any late deferral. A late ticket remains waiting; it is not deleted or marked skipped.
- PostgreSQL transactions allocate numbers and serialize staff queue commands. A partial unique index enforces at most one called ticket per queue.
- Staff commands carry unique IDs and the expected current ticket. The server stores successful command results so retries are idempotent; stale commands return a conflict instead of silently advancing the queue.
- **Finish** marks the current visit done and leaves the next patient waiting. **Call next** is a separate action and is rejected while another visit is active. **Skip** marks the current ticket skipped and calls the next waiting ticket. **Undo skip** returns a skipped ticket to waiting without changing its token/order fields. **Cancel** is limited to waiting tickets; a queue-row lock ensures a race with call-next cannot cancel an already-called ticket.
- Offline staff actions are stored in IndexedDB in creation order. The PIN is not stored. On reconnect, the app replays actions only after staff unlock; a timeout keeps the action available for retry, while a stale-action conflict is shown for staff review.
- Call-up push alerts are sent only for a patient who opted in. Successful delivery is recorded so retries do not repeatedly notify; failed attempts are retried while the ticket remains called. The in-app popup is the fallback when push is unavailable.
- The service worker caches the app shell and built assets for reopening the interface. Queue data, check-ins, and staff changes still require a server connection.

### Wait estimates and reporting

The server samples up to 500 completed visits from the previous 30 days. When the configured minimum number of visits for the current hour is available, it uses that hour’s history; otherwise it uses recent clinic history. The lower and upper wait range use the 25th and 75th percentiles of visit duration multiplied by the patient’s position, including the active visit. With no completed-visit history, it displays no estimate rather than inventing one.

When a ticket is called, the server records its actual arrival-to-call wait. The staff dashboard reports today’s completed visits, average visit duration from the recent-history sample, and average absolute estimate error separately for on-time and late-adjusted tickets. The Daily report uses the selected clinic-local queue date; average wait includes tickets that were called, while average visit time includes completed visits only. Empty averages and busiest-hour results are null and shown as “No data.” CSV includes token number, status, priority/walk-in flags, check-in/call/finish timestamps and wait/visit minutes; print/PDF contains summary metrics only. Neither export contains patient names or phone numbers. The simulator compares FIFO and priority-first ordering using configurable arrivals, priority share, service-time bounds, and an optional repeatable random seed; it does not write simulated data to the database.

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

For laptop-only local testing on `http://localhost`, [start-local.ps1](./server/start-local.ps1) creates and reuses an ignored development key pair and loads optional `STAFF_PIN` and `CLINIC_TIMEZONE` values from `server/.env.local`. The development timezone defaults to `Asia/Kolkata`; set `CLINIC_TIMEZONE` to another IANA timezone when needed. Without a local PIN entry, it uses the shell value or the development default. Use a strong, non-default PIN in production. The local key pair does not make an HTTP LAN address secure for phones.

### Server configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://postgres:dev@localhost:5432/queue` | PostgreSQL connection |
| `STAFF_PIN` | `1234` in development | Shared staff passphrase; production requires a non-default value of at least 12 characters |
| `CLINIC_ID` | `1` | Clinic whose queue this server instance serves |
| `CLINIC_NAME` | unset | Optional name for the configured clinic record |
| `CLINIC_TIMEZONE` | `Asia/Kolkata` in development | IANA timezone for daily queues, forecasts, and displayed clinic time; required in production |
| `NODE_ENV` | `development` | Set to `production` for deployment; enables production configuration checks |
| `PORT` | `3000` | HTTP port |
| `MAX_TRAVEL_MINUTES` | `720` | Upper bound for travel-time values sent by legacy API clients; not shown in the patient check-in UI |
| `LATE_QUEUE_SHIFT` | `3` | Number of queue places to move a late ticket back |
| `FORECAST_HOURLY_MIN_SAMPLES` | `5` | Same-hour history required before using hourly estimates |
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
| `STAFF_PIN` | Strong, non-default staff passphrase of at least 12 characters |
| `CLINIC_TIMEZONE` | Clinic IANA timezone, such as `Asia/Kolkata` |
| `VAPID_PUBLIC_KEY` | Optional; required for browser push |
| `VAPID_PRIVATE_KEY` | Optional secret; required for browser push |
| `VAPID_SUBJECT` | Optional push contact, such as `mailto:you@example.com` |

Render supplies `PORT`. Keep the VAPID private key out of the repository and enter it only in Render's environment settings. For mobile background notifications, configure all three VAPID variables and use Render's HTTPS URL. The Render deployment itself must be created before that public URL exists.

## Tests

With PostgreSQL running and `DATABASE_URL` set, run `npm test` in `server/`. The integration tests use a temporary clinic and clean it up afterward. They cover concurrent check-ins, idempotent retries, simultaneous call-next requests, offline replay conflicts, timezone-based queue dates, separate forecast errors, priority controls, call-alert opt-in storage, immediate staff PIN retries, minimum production passphrase length, and production configuration guards.

## Production notes

Use HTTPS, persistent PostgreSQL, a strong staff passphrase, and a shared rate limiter if running multiple server instances. The shared passphrase does not provide individual staff accounts or audit attribution; proper staff logins remain a future improvement. Queue priority is an operational control and does not replace clinical triage.
