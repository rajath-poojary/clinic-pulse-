const express = require('express')
const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { isDeepStrictEqual } = require('util')
const { Pool } = require('pg')
const { Server } = require('socket.io')
const webpush = require('web-push')

const NODE_ENV = process.env.NODE_ENV || 'development'
const configuredPin = process.env.STAFF_PIN?.trim() || null
const configuredTimezone = process.env.CLINIC_TIMEZONE?.trim() || null
const CLINIC_TIMEZONE = configuredTimezone || 'UTC'
const CLINIC_ID = Number.parseInt(process.env.CLINIC_ID || '1', 10)
const CLINIC_NAME = process.env.CLINIC_NAME?.trim() || null
const MAX_TRAVEL_MINUTES = Number.parseInt(process.env.MAX_TRAVEL_MINUTES || '720', 10)
const LATE_QUEUE_SHIFT = Number.parseInt(process.env.LATE_QUEUE_SHIFT || '3', 10)
const FORECAST_HOURLY_MIN_SAMPLES = Number.parseInt(process.env.FORECAST_HOURLY_MIN_SAMPLES || '5', 10)
const PIN_FAILURE_LIMIT = Number.parseInt(process.env.PIN_FAILURE_LIMIT || '5', 10)
const PIN_LOCKOUT_MS = Number.parseInt(process.env.PIN_LOCKOUT_MS || '900000', 10)
const PUSH_INTERVAL_MS = Number.parseInt(process.env.PUSH_INTERVAL_MS || '30000', 10)
const QUEUE_REFRESH_INTERVAL_MS = Number.parseInt(process.env.QUEUE_REFRESH_INTERVAL_MS || '30000', 10)
const JOIN_LIMIT = Number.parseInt(process.env.JOIN_LIMIT_PER_MINUTE || '30', 10)
const PORT = Number.parseInt(process.env.PORT || '3000', 10)
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || ''
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || ''
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || ''
const pushConfigured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && VAPID_SUBJECT)

if (NODE_ENV === 'production' && (!configuredPin || configuredPin === '1234')) {
  throw new Error('Set a non-default STAFF_PIN before running in production.')
}
if (NODE_ENV === 'production' && !configuredTimezone) {
  throw new Error('Set CLINIC_TIMEZONE before running in production.')
}
if (!/^[A-Za-z0-9_+./-]+$/.test(CLINIC_TIMEZONE)) {
  throw new Error('CLINIC_TIMEZONE must be a valid IANA timezone.')
}
try {
  new Intl.DateTimeFormat('en-US', { timeZone: CLINIC_TIMEZONE })
} catch {
  throw new Error('CLINIC_TIMEZONE must be a valid IANA timezone.')
}
const PIN = configuredPin || '1234'
const snapshotCache = new Map()
const snapshotInFlight = new Map()
const queueJoinHits = new Map()
const pinFailures = new Map()
const sendingCallAlerts = new Set()
const SNAPSHOT_TTL_MS = 1500
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

if (![CLINIC_ID, MAX_TRAVEL_MINUTES, LATE_QUEUE_SHIFT, FORECAST_HOURLY_MIN_SAMPLES, PIN_FAILURE_LIMIT, PIN_LOCKOUT_MS, PUSH_INTERVAL_MS, QUEUE_REFRESH_INTERVAL_MS, JOIN_LIMIT, PORT].every(Number.isFinite)) {
  throw new Error('Queue configuration values must be finite numbers.')
}
if (CLINIC_ID < 1 || MAX_TRAVEL_MINUTES < 0 || LATE_QUEUE_SHIFT < 1 ||
    FORECAST_HOURLY_MIN_SAMPLES < 1 || PIN_FAILURE_LIMIT < 1 || PIN_LOCKOUT_MS < 1000 ||
    PUSH_INTERVAL_MS < 1000 || QUEUE_REFRESH_INTERVAL_MS < 1000 || JOIN_LIMIT < 1 ||
    PORT < 1 || PORT > 65535) {
  throw new Error('Queue configuration values are outside their allowed ranges.')
}
if (CLINIC_NAME && CLINIC_NAME.length > 100) {
  throw new Error('CLINIC_NAME must be 100 characters or fewer.')
}
if ((VAPID_PUBLIC_KEY || VAPID_PRIVATE_KEY || VAPID_SUBJECT) && !pushConfigured) {
  throw new Error('Configure VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT together.')
}
if (pushConfigured) webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)

const db = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:dev@localhost:5432/queue',
  options: `-c TimeZone=${CLINIC_TIMEZONE}`
})
const app = express()
const server = http.createServer(app)
const io = new Server(server)

app.use(express.json({ limit: '32kb' }))

class HttpError extends Error {
  constructor(status, message, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

const route = fn => (req, res) => fn(req, res).catch(error => {
  if (error instanceof HttpError) {
    const payload = { error: error.message }
    if (error.code) payload.code = error.code
    return res.status(error.status).json(payload)
  }
  console.error(error)
  res.status(500).json({ error: 'Something went wrong. Try again.' })
})

async function tx(fn) {
  const connection = await db.connect()
  try {
    await connection.query('BEGIN')
    const result = await fn(connection)
    await connection.query('COMMIT')
    return result
  } catch (error) {
    await connection.query('ROLLBACK')
    throw error
  } finally {
    connection.release()
  }
}

const validUuid = value => typeof value === 'string' && UUID_PATTERN.test(value)
const staffRoom = clinicId => `clinic:${clinicId}:staff`
const displayRoom = clinicId => `clinic:${clinicId}:display`
const ticketRoom = tokenId => `ticket:${tokenId}`

async function today(connection) {
  const { rows } = await connection.query(
    `INSERT INTO queues(clinic_id) VALUES($1) ON CONFLICT(clinic_id,date)
     DO UPDATE SET clinic_id=EXCLUDED.clinic_id RETURNING id`, [CLINIC_ID])
  return rows[0].id
}

async function currentQueueId() {
  const { rows } = await db.query('SELECT id FROM queues WHERE clinic_id=$1 AND date=CURRENT_DATE', [CLINIC_ID])
  return rows[0]?.id ?? null
}

function checkStaffPin(candidate, ip) {
  const now = Date.now()
  const previous = pinFailures.get(ip)
  const supplied = Buffer.from(String(candidate || ''))
  const expected = Buffer.from(PIN)
  const valid = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)
  if (valid) {
    pinFailures.delete(ip)
    return { ok: true }
  }
  if (previous?.lockedUntil > now) {
    return { ok: false, status: 429, error: 'Too many incorrect PIN attempts. Try again later.' }
  }
  if (previous?.lockedUntil && previous.lockedUntil <= now) pinFailures.delete(ip)

  const entry = pinFailures.get(ip) || { count: 0, lockedUntil: 0 }
  entry.count += 1
  entry.lastFailure = now
  if (entry.count >= PIN_FAILURE_LIMIT) entry.lockedUntil = now + PIN_LOCKOUT_MS
  pinFailures.set(ip, entry)
  return entry.lockedUntil
    ? { ok: false, status: 429, error: 'Too many incorrect PIN attempts. Try again later.' }
    : { ok: false, status: 401, error: 'Wrong PIN' }
}

const staff = (req, res, next) => {
  const result = checkStaffPin(req.get('x-pin'), req.ip)
  if (!result.ok) return res.status(result.status).json({ error: result.error })
  next()
}

setInterval(() => {
  const now = Date.now()
  const cutoff = now - PIN_LOCKOUT_MS
  for (const [ip, entry] of pinFailures) {
    if (!entry.lockedUntil && entry.lastFailure < cutoff) pinFailures.delete(ip)
    else if (entry.lockedUntil && entry.lockedUntil <= now) pinFailures.delete(ip)
  }
}, 60000).unref()

let joinWindowStartedAt = Date.now()
const limitJoin = (req, res, next) => {
  const now = Date.now()
  if (now - joinWindowStartedAt >= 60000) {
    queueJoinHits.clear()
    joinWindowStartedAt = now
  }
  const count = (queueJoinHits.get(req.ip) || 0) + 1
  queueJoinHits.set(req.ip, count)
  if (count > JOIN_LIMIT) return res.status(429).json({ error: 'Too many check-ins. Wait a minute.' })
  next()
}

async function visitProfile() {
  const { rows } = await db.query(
    `WITH recent_visits AS (
       SELECT EXTRACT(EPOCH FROM (t.done_at-t.called_at))/60.0 AS minutes,
         EXTRACT(HOUR FROM t.called_at)::int AS hour
       FROM tokens t JOIN queues q ON q.id=t.queue_id
       WHERE q.clinic_id=$1 AND q.date >= CURRENT_DATE - 30 AND q.date <= CURRENT_DATE
         AND t.status='done' AND t.called_at IS NOT NULL
         AND t.done_at >= CURRENT_DATE - INTERVAL '30 days'
         AND t.done_at < CURRENT_DATE + INTERVAL '1 day'
       ORDER BY t.done_at DESC LIMIT 500
     )
     SELECT COUNT(*)::int AS sample_count,
       COUNT(*) FILTER (WHERE hour=EXTRACT(HOUR FROM now())::int)::int AS hourly_sample_count,
       AVG(minutes)::float AS all_average,
       PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY minutes)::float AS all_low,
       PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY minutes)::float AS all_high,
       AVG(minutes) FILTER (WHERE hour=EXTRACT(HOUR FROM now())::int)::float AS hourly_average,
       PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY minutes)
         FILTER (WHERE hour=EXTRACT(HOUR FROM now())::int) AS hourly_low,
       PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY minutes)
         FILTER (WHERE hour=EXTRACT(HOUR FROM now())::int) AS hourly_high
     FROM recent_visits`, [CLINIC_ID])
  const profile = rows[0]
  const useHourly = profile.hourly_sample_count >= FORECAST_HOURLY_MIN_SAMPLES
  const low = useHourly ? profile.hourly_low : profile.all_low
  const high = useHourly ? profile.hourly_high : profile.all_high
  return {
    sampleCount: profile.sample_count,
    hourlySampleCount: profile.hourly_sample_count,
    basedOn: useHourly ? 'same-hour visits' : 'recent clinic visits',
    average: useHourly ? profile.hourly_average : profile.all_average,
    low,
    high
  }
}

function estimateRange(position, profile) {
  if (!profile.sampleCount || profile.low == null || profile.high == null) return { min: null, max: null }
  return {
    min: Math.max(0, Math.ceil(position * profile.low)),
    max: Math.max(0, Math.ceil(position * profile.high))
  }
}

async function buildSnapshot(queueId) {
  const [{ rows }, profile] = await Promise.all([
    db.query(
      `SELECT id,number,name,phone,status,priority,deferred_positions,late_used,travel_minutes,
          estimate_min,estimate_max,created_at,called_at
       FROM tokens WHERE queue_id=$1 AND status IN ('waiting','called')
       ORDER BY CASE WHEN status='called' THEN 0 ELSE 1 END,
         priority DESC,(number+deferred_positions),number DESC`, [queueId]),
    visitProfile()
  ])
  const current = rows.find(token => token.status === 'called') || null
  const waiting = rows.filter(token => token.status === 'waiting')
  const ticketById = new Map()
  const estimateIds = []
  const estimateMins = []
  const estimateMaxes = []

  for (let index = 0; index < waiting.length; index += 1) {
    const token = waiting[index]
    const estimate = estimateRange(index + (current ? 1 : 0), profile)
    estimateIds.push(token.id)
    estimateMins.push(estimate.min)
    estimateMaxes.push(estimate.max)
    token.estimate_min = estimate.min
    token.estimate_max = estimate.max
    token.ahead = index
    ticketById.set(token.id, {
      id: token.id,
      number: token.number,
      status: token.status,
      ahead: index,
      serving: current?.number ?? null,
      waitMin: estimate.min,
      waitMax: estimate.max,
      lateUsed: token.late_used
    })
  }

  if (estimateIds.length) {
    await db.query(
      `UPDATE tokens t SET estimate_min=v.estimate_min,estimate_max=v.estimate_max
       FROM unnest($1::uuid[],$2::int[],$3::int[]) AS v(id,estimate_min,estimate_max)
       WHERE t.id=v.id`, [estimateIds, estimateMins, estimateMaxes])
  }

  if (current) {
    ticketById.set(current.id, {
      id: current.id,
      number: current.number,
      status: current.status,
      ahead: 0,
      serving: current.number,
      waitMin: 0,
      waitMax: 0,
      lateUsed: current.late_used
    })
  }

  const { rows: metricRows } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE status='done' AND done_at >= CURRENT_DATE
        AND done_at < CURRENT_DATE + INTERVAL '1 day')::int AS served,
       AVG(ABS(actual_wait_minutes-(estimate_min+estimate_max)/2.0))
         FILTER (WHERE actual_wait_minutes IS NOT NULL AND estimate_min IS NOT NULL)::float AS estimate_error,
       AVG(ABS(actual_wait_minutes-(estimate_min+estimate_max)/2.0))
         FILTER (WHERE actual_wait_minutes IS NOT NULL AND estimate_min IS NOT NULL AND late_used=FALSE)::float
         AS regular_estimate_error,
       AVG(ABS(actual_wait_minutes-(estimate_min+estimate_max)/2.0))
         FILTER (WHERE actual_wait_minutes IS NOT NULL AND estimate_min IS NOT NULL AND late_used=TRUE)::float
         AS late_estimate_error
     FROM tokens WHERE queue_id=$1`, [queueId])
  const roundedError = value => value == null ? null : Math.round(value * 10) / 10
  const staffSnapshot = {
    list: rows.map(token => ({
      id: token.id,
      number: token.number,
      name: token.name,
      phone: token.phone,
      status: token.status,
      priority: token.priority,
      lateUsed: token.late_used,
      ahead: token.ahead ?? null
    })),
    served: metricRows[0].served,
    avg: profile.sampleCount ? Math.round(profile.average) : null,
    estimateError: roundedError(metricRows[0].estimate_error),
    regularEstimateError: roundedError(metricRows[0].regular_estimate_error),
    lateEstimateError: roundedError(metricRows[0].late_estimate_error),
    history: {
      sampleCount: profile.sampleCount,
      hourlySampleCount: profile.hourlySampleCount,
      basedOn: profile.basedOn,
      serviceLow: profile.low,
      serviceHigh: profile.high
    }
  }
  const displaySnapshot = {
    currentNumber: current?.number ?? null,
    nextNumber: waiting[0]?.number ?? null,
    waitingCount: waiting.length,
    updatedAt: new Date().toISOString()
  }
  return { staff: staffSnapshot, display: displaySnapshot, ticketById, waiting, current }
}

async function getSnapshot(queueId, force = false) {
  if (snapshotInFlight.has(queueId)) {
    if (!force) return snapshotInFlight.get(queueId)
    await snapshotInFlight.get(queueId).catch(() => {})
  }
  const cached = snapshotCache.get(queueId)
  if (!force && cached && cached.expiresAt > Date.now()) return cached.value
  const pending = buildSnapshot(queueId)
  snapshotInFlight.set(queueId, pending)
  try {
    const snapshot = await pending
    snapshotCache.set(queueId, { value: snapshot, expiresAt: Date.now() + SNAPSHOT_TTL_MS })
    return snapshot
  } finally {
    snapshotInFlight.delete(queueId)
  }
}

async function ticketPayload(tokenId, snapshot) {
  const cached = snapshot.ticketById.get(tokenId)
  if (cached) return cached
  const { rows } = await db.query(
    `SELECT id,number,status,late_used,queue_id FROM tokens
     WHERE id=$1 AND queue_id IN (SELECT id FROM queues WHERE clinic_id=$2 AND date=CURRENT_DATE)`,
    [tokenId, CLINIC_ID])
  if (!rows[0]) return null
  return {
    id: rows[0].id,
    number: rows[0].number,
    status: rows[0].status,
    ahead: 0,
    serving: snapshot.current?.number ?? null,
    waitMin: null,
    waitMax: null,
    lateUsed: rows[0].late_used
  }
}

async function publishSnapshot(queueId, changedTokenIds = []) {
  snapshotCache.delete(queueId)
  const snapshot = await getSnapshot(queueId, true)
  io.to(staffRoom(CLINIC_ID)).emit('queue:update', snapshot.staff)
  io.to(displayRoom(CLINIC_ID)).emit('display:update', snapshot.display)
  for (const [tokenId, ticket] of snapshot.ticketById) {
    io.to(ticketRoom(tokenId)).emit('ticket:update', ticket)
  }
  for (const tokenId of changedTokenIds) {
    if (snapshot.ticketById.has(tokenId)) continue
    const ticket = await ticketPayload(tokenId, snapshot)
    if (ticket) io.to(ticketRoom(tokenId)).emit('ticket:update', ticket)
  }
  return snapshot
}

function socketAck(callback, result) {
  if (typeof callback === 'function') callback(result)
}

io.on('connection', socket => {
  const clientIp = socket.handshake.address || 'unknown'
  socket.on('subscribe:staff', async (pin, callback) => {
    const result = checkStaffPin(pin, clientIp)
    if (!result.ok) {
      socket.leave(staffRoom(CLINIC_ID))
      return socketAck(callback, { ok: false, status: result.status, error: result.error })
    }
    try {
      const queueId = await tx(today)
      socket.join(staffRoom(CLINIC_ID))
      const snapshot = await getSnapshot(queueId)
      socket.emit('queue:update', snapshot.staff)
      socketAck(callback, { ok: true })
    } catch (error) {
      console.error(error)
      socketAck(callback, { ok: false, error: 'Unable to load the staff queue.' })
    }
  })
  socket.on('unsubscribe:staff', () => socket.leave(staffRoom(CLINIC_ID)))
  socket.on('subscribe:ticket', async (tokenId, callback) => {
    if (!validUuid(tokenId)) return socketAck(callback, { ok: false, error: 'Invalid ticket.' })
    try {
      const { rows } = await db.query(
        `SELECT t.queue_id FROM tokens t JOIN queues q ON q.id=t.queue_id
         WHERE t.id=$1 AND q.clinic_id=$2 AND q.date=CURRENT_DATE`, [tokenId, CLINIC_ID])
      if (!rows[0]) return socketAck(callback, { ok: false, error: 'Ticket not found.' })
      socket.join(ticketRoom(tokenId))
      const snapshot = await getSnapshot(rows[0].queue_id)
      const ticket = await ticketPayload(tokenId, snapshot)
      if (ticket) socket.emit('ticket:update', ticket)
      socketAck(callback, { ok: true })
    } catch (error) {
      console.error(error)
      socketAck(callback, { ok: false, error: 'Unable to subscribe to ticket updates.' })
    }
  })
  socket.on('subscribe:display', async callback => {
    try {
      socket.join(displayRoom(CLINIC_ID))
      const queueId = await currentQueueId()
      const snapshot = queueId ? await getSnapshot(queueId) : null
      socket.emit('display:update', snapshot?.display ?? {
        currentNumber: null, nextNumber: null, waitingCount: 0, updatedAt: new Date().toISOString()
      })
      socketAck(callback, { ok: true })
    } catch (error) {
      console.error(error)
      socketAck(callback, { ok: false, error: 'Unable to load the display queue.' })
    }
  })
})

app.get('/api/push/key', (req, res) => res.json({
  publicKey: pushConfigured ? VAPID_PUBLIC_KEY : null,
  maxTravelMinutes: MAX_TRAVEL_MINUTES
}))

app.get('/api/clinic', route(async (req, res) => {
  const { rows } = await db.query(
    `SELECT CURRENT_DATE::text AS date,current_setting('TimeZone') AS timezone`)
  res.json(rows[0])
}))

app.post('/api/tokens', limitJoin, route(async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60)
  if (!name) throw new HttpError(400, 'Enter your name.')
  const phone = String(req.body?.phone || '').trim().slice(0, 15)
  const travelValue = req.body?.travelMinutes
  const travelMinutes = travelValue == null || travelValue === '' ? null : Number(travelValue)
  if (travelMinutes !== null && (!Number.isInteger(travelMinutes) || travelMinutes < 0 || travelMinutes > MAX_TRAVEL_MINUTES)) {
    throw new HttpError(400, `Travel time must be between 0 and ${MAX_TRAVEL_MINUTES} minutes.`)
  }
  const requestKey = String(req.body?.key || '').slice(0, 64) || null
  const token = await tx(async connection => {
    const queueId = await today(connection)
    const previous = requestKey && (await connection.query(
      'SELECT id,number FROM tokens WHERE request_key=$1', [requestKey])).rows[0]
    if (previous) return previous
    const { rows: counterRows } = await connection.query(
      'UPDATE queues SET last_token=last_token+1 WHERE id=$1 RETURNING last_token', [queueId])
    return (await connection.query(
      `INSERT INTO tokens(queue_id,number,name,phone,request_key,travel_minutes)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id,number`,
      [queueId, counterRows[0].last_token, name, phone || null, requestKey, travelMinutes])).rows[0]
  })
  const queueId = await currentQueueId()
  await publishSnapshot(queueId)
  res.json(token)
}))

app.get('/api/tokens/:id', route(async (req, res) => {
  if (!validUuid(req.params.id)) throw new HttpError(404, 'Token not found.')
  const { rows } = await db.query(
    `SELECT t.queue_id FROM tokens t JOIN queues q ON q.id=t.queue_id
     WHERE t.id=$1 AND q.clinic_id=$2 AND q.date=CURRENT_DATE`, [req.params.id, CLINIC_ID])
  if (!rows[0]) throw new HttpError(404, 'Token not found.')
  const snapshot = await getSnapshot(rows[0].queue_id)
  const ticket = await ticketPayload(req.params.id, snapshot)
  if (!ticket) throw new HttpError(404, 'Token not found.')
  res.json(ticket)
}))

app.post('/api/tokens/:id/late', route(async (req, res) => {
  if (!validUuid(req.params.id)) throw new HttpError(404, 'Token not found.')
  const { rows } = await db.query(
    `UPDATE tokens t SET late_used=TRUE,deferred_positions=$1
     FROM queues q WHERE q.id=t.queue_id AND q.clinic_id=$2 AND q.date=CURRENT_DATE
       AND t.id=$3 AND t.status='waiting' AND t.late_used=FALSE
     RETURNING t.queue_id`, [LATE_QUEUE_SHIFT, CLINIC_ID, req.params.id])
  if (!rows[0]) throw new HttpError(409, 'This ticket can no longer be moved back.', 'LATE_UNAVAILABLE')
  await publishSnapshot(rows[0].queue_id, [req.params.id])
  res.json({ ok: true, movedBack: LATE_QUEUE_SHIFT })
}))

app.put('/api/tokens/:id/push-subscription', route(async (req, res) => {
  if (!pushConfigured) throw new HttpError(503, 'Browser push alerts are not configured by this clinic.')
  if (!validUuid(req.params.id)) throw new HttpError(404, 'Token not found.')
  const subscription = req.body?.subscription
  const callAlertEnabled = req.body?.callAlert ?? false
  if (typeof callAlertEnabled !== 'boolean') {
    throw new HttpError(400, 'The call-alert preference must be true or false.')
  }
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new HttpError(400, 'A valid browser push subscription is required.')
  }
  let endpoint
  try { endpoint = new URL(subscription.endpoint) } catch { throw new HttpError(400, 'Invalid push endpoint.') }
  if (endpoint.protocol !== 'https:') throw new HttpError(400, 'Push endpoints must use HTTPS.')
  const { rows } = await db.query(
    `UPDATE tokens t SET push_subscription=$1::jsonb,call_alert_enabled=$2,call_alert_sent_at=NULL
     FROM queues q WHERE q.id=t.queue_id AND q.clinic_id=$3 AND q.date=CURRENT_DATE
       AND t.id=$4 AND t.status IN ('waiting','called')
     RETURNING t.id,t.status`, [JSON.stringify(subscription), callAlertEnabled, CLINIC_ID, req.params.id])
  if (!rows[0]) throw new HttpError(404, 'Active ticket not found.')
  if (rows[0].status === 'called' && callAlertEnabled) {
    sendCallAlert(rows[0].id).catch(error => console.error('Unable to send call-up alert:', error))
  }
  res.json({ ok: true })
}))

app.get('/api/staff/queue', staff, route(async (req, res) => {
  const queueId = await tx(today)
  const snapshot = await getSnapshot(queueId)
  res.json(snapshot.staff)
}))

async function findSavedCommand(connection, commandId, action, targetId, payload) {
  const { rows } = await connection.query(
    'SELECT action,target_id,payload,result FROM staff_commands WHERE id=$1', [commandId])
  if (!rows[0]) return null
  const previous = rows[0]
  if (previous.action !== action || previous.target_id !== targetId ||
      !isDeepStrictEqual(previous.payload, payload)) {
    throw new HttpError(409, 'This action ID was already used for a different request.', 'COMMAND_ID_REUSED')
  }
  return previous.result
}

async function saveCommand(connection, commandId, action, targetId, payload, result) {
  await connection.query(
    `INSERT INTO staff_commands(id,action,target_id,payload,result) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)`,
    [commandId, action, targetId, JSON.stringify(payload), JSON.stringify(result)])
}

app.post('/api/staff/:action(next|skip|complete)', staff, route(async (req, res) => {
  const action = req.params.action
  const commandId = req.body?.commandId
  const expectedCurrentId = req.body?.expectedCurrentId
  const hasExpectedCurrent = Object.prototype.hasOwnProperty.call(req.body || {}, 'expectedCurrentId')
  if (!validUuid(commandId) || !hasExpectedCurrent ||
      (expectedCurrentId !== null && !validUuid(expectedCurrentId))) {
    throw new HttpError(400, 'A command ID and expected current ticket are required.')
  }
  const payload = { expectedCurrentId }
  const result = await tx(async connection => {
    const queueId = await today(connection)
    const saved = await findSavedCommand(connection, commandId, action, null, payload)
    if (saved) return { response: saved, changed: [] }

    const { rows: currentRows } = await connection.query(
      `SELECT id FROM tokens WHERE queue_id=$1 AND status='called' FOR UPDATE`, [queueId])
    const currentId = currentRows[0]?.id ?? null
    if (currentId !== expectedCurrentId) {
      throw new HttpError(409, 'The current patient changed. Review the live queue before trying again.', 'STALE_QUEUE')
    }
    if (action === 'next' && currentId) {
      throw new HttpError(409, 'Finish the current visit before calling the next patient.', 'VISIT_IN_PROGRESS')
    }
    if ((action === 'skip' || action === 'complete') && !currentId) {
      const message = action === 'skip' ? 'There is no patient to skip.' : 'There is no patient to finish.'
      throw new HttpError(409, message, 'NO_CURRENT_PATIENT')
    }

    const changed = []
    if (currentId && action !== 'next') {
      await connection.query(
        `UPDATE tokens SET status=$2,done_at=now() WHERE id=$1`,
        [currentId, action === 'skip' ? 'skipped' : 'done'])
      changed.push(currentId)
    }
    let nextId = null
    if (action !== 'complete') {
      const { rows: nextRows } = await connection.query(
        `SELECT id FROM tokens WHERE queue_id=$1 AND status='waiting'
         ORDER BY priority DESC,(number+deferred_positions),number DESC LIMIT 1 FOR UPDATE`, [queueId])
      nextId = nextRows[0]?.id ?? null
      if (nextId) {
        await connection.query(
          `UPDATE tokens SET status='called',called_at=now(),
             actual_wait_minutes=EXTRACT(EPOCH FROM (now()-created_at))/60.0
           WHERE id=$1`, [nextId])
        changed.push(nextId)
      }
    }
    const response = { ok: true, currentTokenId: nextId }
    await saveCommand(connection, commandId, action, null, payload, response)
    return { response, changed }
  })
  const queueId = await currentQueueId()
  if (queueId) await publishSnapshot(queueId, result.changed)
  const calledTokenId = result.response.currentTokenId
  if (calledTokenId && result.changed.includes(calledTokenId)) {
    sendCallAlert(calledTokenId).catch(error => console.error('Unable to send call-up alert:', error))
  }
  res.json(result.response)
}))

app.post('/api/staff/priority/:id', staff, route(async (req, res) => {
  const targetId = req.params.id
  const commandId = req.body?.commandId
  const desired = req.body?.priority
  const expected = req.body?.expectedPriority
  if (!validUuid(targetId) || !validUuid(commandId) ||
      typeof desired !== 'boolean' || typeof expected !== 'boolean') {
    throw new HttpError(400, 'A ticket, command ID, and priority state are required.')
  }
  const payload = { priority: desired, expectedPriority: expected }
  const result = await tx(async connection => {
    const queueId = await today(connection)
    const saved = await findSavedCommand(connection, commandId, 'priority', targetId, payload)
    if (saved) return saved
    const { rows } = await connection.query(
      `SELECT status,priority FROM tokens WHERE id=$1 AND queue_id=$2 FOR UPDATE`, [targetId, queueId])
    if (!rows[0] || rows[0].status !== 'waiting') {
      throw new HttpError(409, 'Only a waiting patient can have priority changed.', 'PATIENT_NOT_WAITING')
    }
    if (Boolean(rows[0].priority) !== expected) {
      throw new HttpError(409, 'This patient priority changed. Review the queue before trying again.', 'STALE_PRIORITY')
    }
    const priority = desired ? 1 : 0
    await connection.query('UPDATE tokens SET priority=$2 WHERE id=$1', [targetId, priority])
    const response = { priority }
    await saveCommand(connection, commandId, 'priority', targetId, payload, response)
    return response
  })
  const queueId = await currentQueueId()
  if (queueId) await publishSnapshot(queueId, [targetId])
  res.json(result)
}))

app.get('/api/display', route(async (req, res) => {
  const queueId = await currentQueueId()
  if (!queueId) return res.json({
    currentNumber: null, nextNumber: null, waitingCount: 0, updatedAt: new Date().toISOString()
  })
  const snapshot = await getSnapshot(queueId)
  res.json(snapshot.display)
}))

async function sendLeaveAlerts() {
  if (!pushConfigured) return
  const queueId = await currentQueueId()
  if (!queueId) return
  const { rows } = await db.query(
    `SELECT id,push_subscription FROM tokens WHERE queue_id=$1 AND status='waiting'
       AND travel_minutes IS NOT NULL AND push_subscription IS NOT NULL AND leave_alert_sent_at IS NULL
       AND estimate_min IS NOT NULL AND estimate_min <= travel_minutes`, [queueId])
  for (const token of rows) {
    try {
      await webpush.sendNotification(token.push_subscription, JSON.stringify({
        title: 'Time to leave',
        body: 'Your estimated wait is within your travel time. Head to the clinic when ready.',
        url: '/'
      }))
      await db.query(
        `UPDATE tokens SET leave_alert_sent_at=now()
         WHERE id=$1 AND status='waiting' AND leave_alert_sent_at IS NULL`, [token.id])
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        await db.query(
          'UPDATE tokens SET push_subscription=NULL,call_alert_enabled=FALSE WHERE id=$1',
          [token.id])
      } else console.error('Unable to send leave-time alert:', error)
    }
  }
}

async function sendCallAlert(tokenId) {
  if (!pushConfigured || sendingCallAlerts.has(tokenId)) return
  sendingCallAlerts.add(tokenId)
  try {
    const { rows } = await db.query(
      `SELECT number,push_subscription FROM tokens
       WHERE id=$1 AND status='called' AND call_alert_enabled=TRUE
         AND push_subscription IS NOT NULL AND call_alert_sent_at IS NULL`, [tokenId])
    if (!rows[0]) return
    try {
      await webpush.sendNotification(rows[0].push_subscription, JSON.stringify({
        title: 'It’s your turn!',
        body: `Token #${rows[0].number} is being called. Please come to the front desk now.`,
        url: '/',
        tag: `clinic-queue-call-${tokenId}`
      }))
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        await db.query(
          'UPDATE tokens SET push_subscription=NULL,call_alert_enabled=FALSE WHERE id=$1',
          [tokenId])
        return
      }
      console.error('Unable to send call-up alert:', error)
      return
    }
    await db.query(
      `UPDATE tokens SET call_alert_sent_at=now()
       WHERE id=$1 AND status='called' AND call_alert_sent_at IS NULL`, [tokenId])
  } finally {
    sendingCallAlerts.delete(tokenId)
  }
}

async function sendPendingCallAlerts() {
  if (!pushConfigured) return
  const queueId = await currentQueueId()
  if (!queueId) return
  const { rows } = await db.query(
    `SELECT id FROM tokens WHERE queue_id=$1 AND status='called'
       AND call_alert_enabled=TRUE AND push_subscription IS NOT NULL AND call_alert_sent_at IS NULL`,
    [queueId])
  await Promise.all(rows.map(token => sendCallAlert(token.id)))
}

async function refreshQueue() {
  const queueId = await currentQueueId()
  if (!queueId) return
  await publishSnapshot(queueId)
  await sendLeaveAlerts()
  await sendPendingCallAlerts()
}

const dist = path.join(__dirname, '../client/dist')
app.use(express.static(dist))
app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')))

db.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'))
  .then(async () => {
    const clinicName = CLINIC_NAME || `Clinic ${CLINIC_ID}`
    if (CLINIC_NAME) {
      await db.query(
        `INSERT INTO clinics(id,name) VALUES($1,$2)
         ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name`, [CLINIC_ID, clinicName])
    } else {
      await db.query(
        'INSERT INTO clinics(id,name) VALUES($1,$2) ON CONFLICT(id) DO NOTHING',
        [CLINIC_ID, clinicName])
    }
    await db.query(
      `SELECT setval(pg_get_serial_sequence('clinics','id'),
        GREATEST((SELECT COALESCE(MAX(id),0) FROM clinics),1), true)`)
    server.listen(PORT, () => {
      console.log(`http://localhost:${PORT}`)
      let running = false
      setInterval(async () => {
        if (running) return
        running = true
        try { await refreshQueue() }
        catch (error) { console.error('Queue refresh failed:', error) }
        finally { running = false }
      }, Math.min(QUEUE_REFRESH_INTERVAL_MS, PUSH_INTERVAL_MS)).unref()
    })
  })
  .catch(error => {
    console.error('Unable to initialize the clinic queue database:', error)
    process.exitCode = 1
  })
