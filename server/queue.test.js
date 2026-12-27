const test = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { Pool } = require('pg')
const { randomUUID } = require('node:crypto')
const webpush = require('web-push')
const ExcelJS = require('exceljs')
const { io: createSocket } = require('socket.io-client')

const testTimezone = new Date().getUTCHours() < 10 ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati'
const testPushKeys = webpush.generateVAPIDKeys()
const db = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:dev@localhost:5432/queue',
  options: `-c TimeZone=${testTimezone}`
})
const staffPin = `test-${randomUUID()}`
const commandIds = new Set()
const foreignClinicIds = new Set()
let clinicId
let clinicDate
let baseUrl
let serverProcess
let serverOutput = ''

async function reservePort() {
  const listener = net.createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  const { port } = listener.address()
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return port
}

async function request(path, options = {}) {
  return fetch(`${baseUrl}${path}`, options)
}

async function join(name, key, phone) {
  const response = await request('/api/tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, key, phone })
  })
  assert.equal(response.status, 200)
  return response.json()
}

async function staffPost(pathname, body, pin = staffPin) {
  return request(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': pin },
    body: JSON.stringify(body)
  })
}

async function staffQueue() {
  const response = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  assert.equal(response.status, 200)
  return response.json()
}

async function ensureCurrentPatient() {
  let queue = await staffQueue()
  let current = queue.list.find(token => token.status === 'called')
  if (current) return current
  if (!queue.list.some(token => token.status === 'waiting')) await join('recall fixture')
  const commandId = randomUUID()
  commandIds.add(commandId)
  const response = await staffPost('/api/staff/next', { commandId, expectedCurrentId: null })
  assert.equal(response.status, 200)
  const result = await response.json()
  queue = await staffQueue()
  current = queue.list.find(token => token.id === result.currentTokenId)
  assert.ok(current)
  return current
}

function dateDaysAgo(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

async function queueForDate(date) {
  const { rows } = await db.query(
    `INSERT INTO queues(clinic_id,date) VALUES($1,$2::date)
     ON CONFLICT(clinic_id,date,batch_number)
     DO UPDATE SET clinic_id=EXCLUDED.clinic_id RETURNING id`,
    [clinicId, date])
  return rows[0].id
}

async function insertReportToken(queueId, date, token) {
  await db.query(
    `INSERT INTO tokens(queue_id,number,name,status,priority,walk_in,created_at,called_at,done_at)
     VALUES($1,$2,$3,$4,$5,$6,
       (($7::date+$8::time) AT TIME ZONE $11),
       CASE WHEN $9::time IS NULL THEN NULL ELSE (($7::date+$9::time) AT TIME ZONE $11) END,
       CASE WHEN $10::time IS NULL THEN NULL ELSE (($7::date+$10::time) AT TIME ZONE $11) END)`,
    [queueId, token.number, `report fixture ${token.number}`, token.status,
      token.priority ? 1 : 0, token.walkIn, date, token.checkedIn, token.called || null,
      token.finished || null, testTimezone])
}

async function runProductionStart(environment) {
  const child = spawn(process.execPath, ['-e', "require('./index.js')"], {
    cwd: __dirname,
    env: { ...process.env, NODE_ENV: 'production', STAFF_PIN: '', CLINIC_TIMEZONE: '', ...environment },
    windowsHide: true
  })
  let output = ''
  child.stdout.on('data', data => { output += data.toString() })
  child.stderr.on('data', data => { output += data.toString() })
  const exitCode = await new Promise(resolve => child.once('close', resolve))
  return { exitCode, output }
}

async function waitForServer() {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null) throw new Error(`Test server exited early: ${serverOutput}`)
    try {
      const response = await request('/api/display')
      if (response.ok) return
    } catch {}
    await delay(100)
  }
  throw new Error(`Test server did not become ready: ${serverOutput}`)
}

test.before(async () => {
  const { rows: clinicRows } = await db.query('SELECT COALESCE(MAX(id),0)+1 AS id FROM clinics')
  clinicId = clinicRows[0].id
  const port = await reservePort()
  baseUrl = `http://127.0.0.1:${port}`
  serverProcess = spawn(process.execPath, ['index.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      CLINIC_ID: String(clinicId),
      CLINIC_TIMEZONE: testTimezone,
      NODE_ENV: 'test',
      PORT: String(port),
      STAFF_PIN: staffPin,
      VAPID_PUBLIC_KEY: testPushKeys.publicKey,
      VAPID_PRIVATE_KEY: testPushKeys.privateKey,
      VAPID_SUBJECT: 'mailto:tests@example.invalid',
      DATABASE_URL: process.env.DATABASE_URL || 'postgres://postgres:dev@localhost:5432/queue'
    },
    windowsHide: true
  })
  serverProcess.stdout.on('data', data => { serverOutput += data.toString() })
  serverProcess.stderr.on('data', data => { serverOutput += data.toString() })
  await waitForServer()
  const clinicResponse = await request('/api/clinic')
  const clinic = await clinicResponse.json()
  clinicDate = clinic.date
})

test.after(async () => {
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill()
    await Promise.race([new Promise(resolve => serverProcess.once('exit', resolve)), delay(5000)])
  }
  if (clinicId) {
    await db.query('DELETE FROM staff_commands WHERE id=ANY($1::uuid[])', [[...commandIds]])
    await db.query('DELETE FROM tokens WHERE queue_id IN (SELECT id FROM queues WHERE clinic_id=$1)', [clinicId])
    await db.query('DELETE FROM queues WHERE clinic_id=$1', [clinicId])
    await db.query('DELETE FROM clinics WHERE id=$1', [clinicId])
  }
  if (foreignClinicIds.size) {
    const ids = [...foreignClinicIds]
    await db.query('DELETE FROM tokens WHERE queue_id IN (SELECT id FROM queues WHERE clinic_id=ANY($1::int[]))', [ids])
    await db.query('DELETE FROM queues WHERE clinic_id=ANY($1::int[])', [ids])
    await db.query('DELETE FROM clinics WHERE id=ANY($1::int[])', [ids])
  }
  await db.end()
})

test('parallel joins get different numbers', async () => {
  const tokens = await Promise.all(Array.from({ length: 15 }, (_, index) => join(`patient ${index}`)))
  assert.equal(new Set(tokens.map(token => token.number)).size, tokens.length)
})

test('the clinic timezone controls the queue date', async () => {
  const response = await request('/api/clinic')
  const clinic = await response.json()
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: testTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date()).map(part => [part.type, part.value]))
  const expectedDate = `${parts.year}-${parts.month}-${parts.day}`
  const utcParts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date()).map(part => [part.type, part.value]))
  const utcDate = `${utcParts.year}-${utcParts.month}-${utcParts.day}`
  assert.equal(response.status, 200)
  assert.equal(clinic.timezone, testTimezone)
  assert.equal(clinic.date, expectedDate)
  assert.notEqual(clinic.date, utcDate)
})

test('unknown API routes return JSON instead of the single-page app shell', async () => {
  const response = await request('/api/not-a-real-route')
  assert.equal(response.status, 404)
  assert.match(response.headers.get('content-type'), /application\/json/)
  assert.deepEqual(await response.json(), { error: 'API endpoint not found.' })
})

test('a retried join returns the same token', async () => {
  const key = randomUUID()
  const [first, retry] = await Promise.all([join('retry patient', key), join('retry patient', key)])
  assert.equal(first.id, retry.id)
})

test('wait ranges use recent completed visits instead of inventing an estimate', async () => {
  const baseline = await join('forecast baseline')
  const baselineResponse = await request(`/api/tokens/${baseline.id}`)
  const baselineTicket = await baselineResponse.json()
  assert.equal(baselineTicket.waitMin, null)
  assert.equal(baselineTicket.waitMax, null)

  const { rows } = await db.query(
    'SELECT id FROM queues WHERE clinic_id=$1 AND date=$2', [clinicId, clinicDate])
  const queueId = rows[0].id
  await db.query(
    `WITH recent AS (
       SELECT COALESCE(MAX(number),0) AS max_number FROM tokens WHERE queue_id=$1
     ), base AS (
       SELECT date_trunc('hour',now()) + INTERVAL '5 minutes' AS called_at
     ), samples AS (
       SELECT generate_series(1,5) AS sample
     )
     INSERT INTO tokens(queue_id,number,name,status,created_at,called_at,done_at)
     SELECT $1,recent.max_number+samples.sample,'history fixture '||samples.sample,'done',
       base.called_at-(samples.sample+5)*INTERVAL '1 minute',
       base.called_at,
       base.called_at+samples.sample*INTERVAL '1 minute'
     FROM recent CROSS JOIN base CROSS JOIN samples`, [queueId])
  await db.query(
    `UPDATE tokens
     SET estimate_min=10,estimate_max=20,actual_wait_minutes=20,late_used=FALSE
     WHERE queue_id=$1 AND name='history fixture 1'`, [queueId])
  await db.query(
    `UPDATE tokens
     SET estimate_min=10,estimate_max=20,actual_wait_minutes=30,late_used=TRUE
     WHERE queue_id=$1 AND name='history fixture 2'`, [queueId])
  await db.query(
    'UPDATE queues SET last_token=(SELECT MAX(number) FROM tokens WHERE queue_id=$1) WHERE id=$1',
    [queueId])

  const patient = await join('forecast patient')
  const response = await request(`/api/tokens/${patient.id}`)
  const ticket = await response.json()
  assert.equal(response.status, 200)
  assert.ok(ticket.waitMin !== null)
  assert.ok(ticket.waitMax >= ticket.waitMin)
  const staffResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const staffQueue = await staffResponse.json()
  assert.equal(staffQueue.estimateError, 10)
  assert.equal(staffQueue.regularEstimateError, 5)
  assert.equal(staffQueue.lateEstimateError, 15)
})

test('two simultaneous call-next requests cannot skip a patient', async () => {
  const beforeResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const before = await beforeResponse.json()
  const nextWaiting = before.list.find(token => token.status === 'waiting')
  assert.ok(nextWaiting)
  const requests = ['first', 'second'].map(async () => {
    const commandId = randomUUID()
    commandIds.add(commandId)
    return request('/api/staff/next', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
      body: JSON.stringify({ commandId, expectedCurrentId: null })
    })
  })
  const responses = await Promise.all(requests)
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409])
  const queueResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const queue = await queueResponse.json()
  assert.equal(queue.list.filter(token => token.status === 'called').length, 1)
  assert.equal(queue.list.find(token => token.status === 'called').id, nextWaiting.id)
})

test('staff sees patient contact details and command retries do not toggle twice', async () => {
  const patient = await join('priority patient', randomUUID(), '5550100200')
  const commandId = randomUUID()
  commandIds.add(commandId)
  const assignBody = { commandId, priority: true, expectedPriority: false }
  const assign = () => request(`/api/staff/priority/${patient.id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
    body: JSON.stringify(assignBody)
  })
  const first = await assign()
  const retry = await assign()
  assert.equal(first.status, 200)
  assert.equal(retry.status, 200)
  assert.deepEqual(await retry.json(), { priority: 1 })

  const queueResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const queue = await queueResponse.json()
  const listed = queue.list.find(token => token.id === patient.id)
  assert.equal(listed.priority, 1)
  assert.equal(listed.phone, '5550100200')

  const clearCommandId = randomUUID()
  commandIds.add(clearCommandId)
  const cleared = await request(`/api/staff/priority/${patient.id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
    body: JSON.stringify({ commandId: clearCommandId, priority: false, expectedPriority: true })
  })
  assert.equal(cleared.status, 200)
  assert.deepEqual(await cleared.json(), { priority: 0 })
})

test('stale staff actions are rejected without changing the queue', async () => {
  const patient = await join('stale-action patient')
  const commandId = randomUUID()
  commandIds.add(commandId)
  const response = await request('/api/staff/next', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
    body: JSON.stringify({
      commandId,
      expectedCurrentId: '00000000-0000-4000-8000-000000000001'
    })
  })
  assert.equal(response.status, 409)
  assert.equal((await response.json()).code, 'STALE_QUEUE')
  const queueResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const queue = await queueResponse.json()
  assert.equal(queue.list.find(token => token.id === patient.id).status, 'waiting')
})

test('offline call-next replay rejects the duplicate after an explicit finish', async () => {
  const beforeResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const before = await beforeResponse.json()
  const current = before.list.find(token => token.status === 'called')
  assert.ok(current)

  const finishCommandId = randomUUID()
  commandIds.add(finishCommandId)
  const finishResponse = await request('/api/staff/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
    body: JSON.stringify({ commandId: finishCommandId, expectedCurrentId: current.id })
  })
  assert.equal(finishResponse.status, 200)

  const sendNext = commandId => request('/api/staff/next', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
    body: JSON.stringify({ commandId, expectedCurrentId: null })
  })
  const firstCommandId = randomUUID()
  const replayCommandId = randomUUID()
  commandIds.add(firstCommandId)
  commandIds.add(replayCommandId)
  const firstResponse = await sendNext(firstCommandId)
  const first = await firstResponse.json()
  assert.equal(firstResponse.status, 200)

  const replayResponse = await sendNext(replayCommandId)
  assert.equal(replayResponse.status, 409)
  assert.equal((await replayResponse.json()).code, 'STALE_QUEUE')
  const afterResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const after = await afterResponse.json()
  assert.equal(after.list.find(token => token.status === 'called').id, first.currentTokenId)
})

test('check-ins during a current visit are stored, then finish and call-next work in sequence', async () => {
  const beforeResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const before = await beforeResponse.json()
  const current = before.list.find(token => token.status === 'called')
  assert.ok(current)

  const arriving = await join('arriving during consultation', randomUUID())
  const afterJoinResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const afterJoin = await afterJoinResponse.json()
  assert.equal(afterJoin.list.find(token => token.id === current.id).status, 'called')
  assert.equal(afterJoin.list.find(token => token.id === arriving.id).status, 'waiting')
  const persistedArrival = await db.query('SELECT status FROM tokens WHERE id=$1', [arriving.id])
  assert.equal(persistedArrival.rows[0].status, 'waiting')

  const prematureCommandId = randomUUID()
  commandIds.add(prematureCommandId)
  const prematureNext = await request('/api/staff/next', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
    body: JSON.stringify({ commandId: prematureCommandId, expectedCurrentId: current.id })
  })
  assert.equal(prematureNext.status, 409)
  assert.equal((await prematureNext.json()).code, 'VISIT_IN_PROGRESS')
  const stillCurrent = await db.query('SELECT status FROM tokens WHERE id=$1', [current.id])
  assert.equal(stillCurrent.rows[0].status, 'called')

  const commandId = randomUUID()
  commandIds.add(commandId)
  const body = { commandId, expectedCurrentId: current.id }
  const finish = () => request('/api/staff/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
    body: JSON.stringify(body)
  })
  const response = await finish()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, currentTokenId: null })
  const retry = await finish()
  assert.equal(retry.status, 200)
  assert.deepEqual(await retry.json(), { ok: true, currentTokenId: null })

  const completed = await db.query('SELECT status FROM tokens WHERE id=$1', [current.id])
  assert.equal(completed.rows[0].status, 'done')
  const afterFinishResponse = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  const afterFinish = await afterFinishResponse.json()
  assert.equal(afterFinish.list.some(token => token.status === 'called'), false)
  assert.equal(afterFinish.list.some(token => token.id === current.id), false)
  assert.equal(afterFinish.list.find(token => token.id === arriving.id).status, 'waiting')
  const nextWaiting = afterFinish.list.find(token => token.status === 'waiting')
  assert.ok(nextWaiting)

  const nextCommandId = randomUUID()
  commandIds.add(nextCommandId)
  const nextResponse = await request('/api/staff/next', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pin': staffPin },
    body: JSON.stringify({ commandId: nextCommandId, expectedCurrentId: null })
  })
  assert.equal(nextResponse.status, 200)
  assert.deepEqual(await nextResponse.json(), { ok: true, currentTokenId: nextWaiting.id })
  const calledNext = await db.query('SELECT status FROM tokens WHERE id=$1', [nextWaiting.id])
  assert.equal(calledNext.rows[0].status, 'called')
})

test('incorrect staff PINs do not impose a timed lockout', async () => {
  const attempts = []
  for (let index = 0; index < 5; index += 1) {
    attempts.push(await request('/api/staff/queue', { headers: { 'x-pin': `wrong-${index}` } }))
  }
  assert.deepEqual(attempts.map(response => response.status), [401, 401, 401, 401, 401])
  assert.equal(attempts[4].headers.get('retry-after'), null)
  const immediatelyAfterFailures = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  assert.equal(immediatelyAfterFailures.status, 200)
})

test('production startup requires an explicit non-default PIN and clinic timezone', async () => {
  const missingPin = await runProductionStart({})
  assert.equal(missingPin.exitCode, 1)
  assert.match(missingPin.output, /Set a non-default STAFF_PIN/)

  const defaultPin = await runProductionStart({ STAFF_PIN: '1234', CLINIC_TIMEZONE: testTimezone })
  assert.equal(defaultPin.exitCode, 1)
  assert.match(defaultPin.output, /Set a non-default STAFF_PIN/)

  const shortPin = await runProductionStart({ STAFF_PIN: 'short-pass', CLINIC_TIMEZONE: testTimezone })
  assert.equal(shortPin.exitCode, 1)
  assert.match(shortPin.output, /at least 12 characters/)

  const missingTimezone = await runProductionStart({ STAFF_PIN: 'production-test-pin' })
  assert.equal(missingTimezone.exitCode, 1)
  assert.match(missingTimezone.output, /Set CLINIC_TIMEZONE/)
})

test('walk-ins join behind existing waiters, including patients marked late', async () => {
  const latePatient = await join('late walk-in ordering fixture', randomUUID())
  const lateResponse = await request(`/api/tokens/${latePatient.id}/late`, { method: 'POST' })
  assert.equal(lateResponse.status, 200)

  const existingQueue = await staffQueue()
  const existingWaiters = existingQueue.list
    .filter(token => token.status === 'waiting')
    .map(token => token.id)
  const key = randomUUID()
  const response = await staffPost('/api/staff/walk-ins', {
    name: 'walk-in ordering fixture',
    key
  })
  assert.equal(response.status, 200)
  const walkIn = await response.json()

  const updatedQueue = await staffQueue()
  const waitingIds = updatedQueue.list
    .filter(token => token.status === 'waiting')
    .map(token => token.id)
  const walkInIndex = waitingIds.indexOf(walkIn.id)
  assert.ok(walkInIndex >= 0)
  assert.ok(existingWaiters.every(id => waitingIds.indexOf(id) < walkInIndex))
})

test('staff walk-ins use transactional token numbers and idempotent retries', async () => {
  const key = randomUUID()
  const body = { name: 'front desk walk-in', phone: '', key }
  const [first, retry] = await Promise.all([
    staffPost('/api/staff/walk-ins', body),
    staffPost('/api/staff/walk-ins', body)
  ])
  assert.equal(first.status, 200)
  assert.equal(retry.status, 200)
  const firstToken = await first.json()
  const retriedToken = await retry.json()
  assert.deepEqual(retriedToken, firstToken)
  const concurrentWalkIns = await Promise.all(Array.from({ length: 4 }, (_, index) =>
    staffPost('/api/staff/walk-ins', {
      name: `parallel walk-in ${index}`,
      key: randomUUID()
    })))
  assert.ok(concurrentWalkIns.every(response => response.status === 200))
  const concurrentTokens = await Promise.all(concurrentWalkIns.map(response => response.json()))
  assert.equal(new Set([firstToken, ...concurrentTokens].map(token => token.number)).size, 5)
  const stored = await db.query(
    'SELECT walk_in FROM tokens WHERE id=$1 AND queue_id IN (SELECT id FROM queues WHERE clinic_id=$2)',
    [firstToken.id, clinicId])
  assert.equal(stored.rows[0].walk_in, true)
  const queue = await staffQueue()
  assert.equal(queue.list.some(token => token.id === firstToken.id), true)
})

test('waiting patients can cancel once, while called patients cannot cancel', async () => {
  const waiting = await join('cancel patient', randomUUID())
  const cancel = () => request(`/api/tokens/${waiting.id}/cancel`, { method: 'POST' })
  const cancelled = await cancel()
  assert.equal(cancelled.status, 200)
  assert.deepEqual(await cancelled.json(), { ok: true, status: 'cancelled' })
  const retry = await cancel()
  assert.equal(retry.status, 200)
  const ticketResponse = await request(`/api/tokens/${waiting.id}`)
  assert.equal((await ticketResponse.json()).status, 'cancelled')
  const queue = await staffQueue()
  assert.equal(queue.list.some(token => token.id === waiting.id), false)

  const current = await ensureCurrentPatient()
  const calledCancel = await request(`/api/tokens/${current.id}/cancel`, { method: 'POST' })
  assert.equal(calledCancel.status, 409)
  assert.equal((await calledCancel.json()).code, 'CANCEL_UNAVAILABLE')
  const stillCalled = await db.query('SELECT status FROM tokens WHERE id=$1', [current.id])
  assert.equal(stillCalled.rows[0].status, 'called')
})

test('cancellation racing with call-next never calls a cancelled token', async () => {
  const current = await ensureCurrentPatient()
  const finishId = randomUUID()
  commandIds.add(finishId)
  const finish = await staffPost('/api/staff/complete', {
    commandId: finishId,
    expectedCurrentId: current.id
  })
  assert.equal(finish.status, 200)
  let queue = await staffQueue()
  while (queue.list.filter(token => token.status === 'waiting').length < 2) {
    await join('cancel race follower')
    queue = await staffQueue()
  }
  const target = queue.list.find(token => token.status === 'waiting')
  assert.ok(target)
  const nextId = randomUUID()
  commandIds.add(nextId)
  const [nextResponse, cancelResponse] = await Promise.all([
    staffPost('/api/staff/next', { commandId: nextId, expectedCurrentId: null }),
    request(`/api/tokens/${target.id}/cancel`, { method: 'POST' })
  ])
  const nextResult = await nextResponse.json()
  assert.equal(nextResponse.status, 200)
  assert.ok([200, 409].includes(cancelResponse.status))
  const saved = await db.query('SELECT status FROM tokens WHERE id=$1', [target.id])
  const after = await staffQueue()
  assert.equal(after.list.filter(token => token.status === 'called').length, 1)
  if (cancelResponse.status === 200) {
    assert.equal(saved.rows[0].status, 'cancelled')
    assert.notEqual(nextResult.currentTokenId, target.id)
  } else {
    assert.equal((await cancelResponse.json()).code, 'CANCEL_UNAVAILABLE')
    assert.equal(saved.rows[0].status, 'called')
    assert.equal(nextResult.currentTokenId, target.id)
  }
})

test('recall repeats the patient alert without changing the called status', async () => {
  const current = await ensureCurrentPatient()
  const socket = createSocket(baseUrl, { transports: ['websocket'], reconnection: false })
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('connect_error', reject)
    })
    const subscription = await new Promise(resolve => {
      socket.emit('subscribe:ticket', current.id, resolve)
    })
    assert.equal(subscription.ok, true)
    let recallCount = 0
    socket.on('ticket:recall', () => { recallCount += 1 })
    const event = new Promise(resolve => socket.once('ticket:recall', resolve))
    const commandId = randomUUID()
    commandIds.add(commandId)
    const body = { commandId, expectedCurrentId: current.id }
    const first = await staffPost('/api/staff/recall', body)
    assert.equal(first.status, 200)
    assert.equal((await event).number, current.number)
    const retry = await staffPost('/api/staff/recall', body)
    assert.equal(retry.status, 200)
    await delay(50)
    assert.equal(recallCount, 1)
    const saved = await db.query('SELECT status FROM tokens WHERE id=$1', [current.id])
    assert.equal(saved.rows[0].status, 'called')

    const staleId = randomUUID()
    commandIds.add(staleId)
    const stale = await staffPost('/api/staff/recall', {
      commandId: staleId,
      expectedCurrentId: null
    })
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).code, 'STALE_QUEUE')
  } finally {
    socket.close()
  }
})

test('undo skip restores the original waiting order without making a second current patient', async () => {
  const current = await ensureCurrentPatient()
  await join('undo skip follower')
  const before = await db.query(
    'SELECT number,priority,deferred_positions FROM tokens WHERE id=$1', [current.id])
  const skipId = randomUUID()
  commandIds.add(skipId)
  const skipped = await staffPost('/api/staff/skip', {
    commandId: skipId,
    expectedCurrentId: current.id
  })
  assert.equal(skipped.status, 200)
  const afterSkip = await skipped.json()
  const skippedRow = await db.query(
    'SELECT status FROM tokens WHERE id=$1', [current.id])
  assert.equal(skippedRow.rows[0].status, 'skipped')
  assert.ok(afterSkip.currentTokenId)

  const undoId = randomUUID()
  commandIds.add(undoId)
  const undoBody = { commandId: undoId, expectedStatus: 'skipped' }
  const undone = await staffPost(`/api/staff/undo-skip/${current.id}`, undoBody)
  assert.equal(undone.status, 200)
  assert.deepEqual(await undone.json(), { ok: true, status: 'waiting' })
  const retry = await staffPost(`/api/staff/undo-skip/${current.id}`, undoBody)
  assert.equal(retry.status, 200)
  const restored = await db.query(
    'SELECT status,number,priority,deferred_positions,called_at,done_at FROM tokens WHERE id=$1',
    [current.id])
  assert.equal(restored.rows[0].status, 'waiting')
  assert.equal(restored.rows[0].number, before.rows[0].number)
  assert.equal(restored.rows[0].priority, before.rows[0].priority)
  assert.equal(restored.rows[0].deferred_positions, before.rows[0].deferred_positions)
  assert.equal(restored.rows[0].called_at, null)
  assert.equal(restored.rows[0].done_at, null)
  const queue = await staffQueue()
  assert.equal(queue.list.filter(token => token.status === 'called').length, 1)
  assert.equal(queue.list.find(token => token.status === 'called').id, afterSkip.currentTokenId)

  const staleId = randomUUID()
  commandIds.add(staleId)
  const stale = await staffPost(`/api/staff/undo-skip/${current.id}`, {
    commandId: staleId,
    expectedStatus: 'skipped'
  })
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).code, 'STALE_STATUS')
})

test('daily report totals the selected clinic day and orders token rows by check-in', async () => {
  const reportDate = dateDaysAgo(45)
  const queueId = await queueForDate(reportDate)
  const { rows: otherClinicRows } = await db.query(
    `INSERT INTO clinics(name) VALUES('report isolation fixture') RETURNING id`)
  const otherClinicId = otherClinicRows[0].id
  foreignClinicIds.add(otherClinicId)
  const { rows: otherQueueRows } = await db.query(
    `INSERT INTO queues(clinic_id,date) VALUES($1,$2::date) RETURNING id`,
    [otherClinicId, reportDate])
  await insertReportToken(otherQueueRows[0].id, reportDate, {
    number: 1, status: 'done', checkedIn: '09:00', called: '09:05', finished: '09:10'
  })
  const fixtures = [
    { number: 1, status: 'done', priority: true, walkIn: true, checkedIn: '09:00', called: '09:10', finished: '09:20' },
    { number: 2, status: 'skipped', checkedIn: '09:45', called: '09:50', finished: '09:52' },
    { number: 3, status: 'cancelled', walkIn: true, checkedIn: '10:05' },
    { number: 4, status: 'waiting', priority: true, checkedIn: '10:10' },
    { number: 5, status: 'called', checkedIn: '09:30', called: '09:50' }
  ]
  for (const fixture of fixtures) await insertReportToken(queueId, reportDate, fixture)

  const wrongPin = await request(`/api/staff/report?date=${reportDate}`, { headers: { 'x-pin': 'wrong-report-pin' } })
  assert.equal(wrongPin.status, 401)
  const response = await request(`/api/staff/report?date=${reportDate}`, { headers: { 'x-pin': staffPin } })
  assert.equal(response.status, 200)
  const report = await response.json()
  assert.equal(report.date, reportDate)
  const { averageWaitMinutes, averageVisitMinutes, ...totals } = report.summary
  assert.deepEqual(totals, {
    totalCheckIns: 5,
    completed: 1,
    skipped: 1,
    cancelled: 1,
    waiting: 1,
    called: 1,
    active: 2,
    walkIns: 2,
    priorityPatients: 2,
    busiestHour: 9
  })
  assert.ok(Math.abs(averageWaitMinutes - 35 / 3) < 0.02)
  assert.equal(averageVisitMinutes, 10)
  assert.equal(report.tokens.length, 5)
  assert.ok(report.tokens.every(token => !Object.hasOwn(token, 'name') && !Object.hasOwn(token, 'phone')))
  assert.deepEqual(report.tokens.map(token => token.number), [1, 5, 2, 3, 4])
  assert.equal(report.tokens.find(token => token.number === 1).walkIn, true)
  assert.equal(report.tokens.find(token => token.number === 1).priority, true)
  assert.equal(report.tokens.find(token => token.status === 'skipped').finishedAt, null)
  assert.equal(report.tokens.find(token => token.status === 'skipped').visitMinutes, null)
  const defaultReport = await request('/api/staff/report', { headers: { 'x-pin': staffPin } })
  assert.equal((await defaultReport.json()).date, clinicDate)
})

test('daily report uses the clinic date at a UTC boundary', async () => {
  const reportDate = dateDaysAgo(70)
  const checkInTime = testTimezone === 'Pacific/Kiritimati' ? '00:15' : '23:45'
  const { rows } = await db.query(
    'SELECT (($1::date+$2::time) AT TIME ZONE $3) AS instant',
    [reportDate, checkInTime, testTimezone])
  assert.notEqual(rows[0].instant.toISOString().slice(0, 10), reportDate)
  const queueId = await queueForDate(reportDate)
  await insertReportToken(queueId, reportDate, {
    number: 1, status: 'waiting', checkedIn: checkInTime
  })
  const response = await request(`/api/staff/report?date=${reportDate}`, { headers: { 'x-pin': staffPin } })
  assert.equal(response.status, 200)
  const report = await response.json()
  assert.equal(report.summary.totalCheckIns, 1)
  assert.equal(report.summary.busiestHour, Number(checkInTime.slice(0, 2)))
  assert.equal(report.tokens[0].checkedInAt, `${reportDate} ${checkInTime}:00`)
})

test('daily report represents an empty clinic day without fabricated averages', async () => {
  const reportDate = dateDaysAgo(130)
  const response = await request(`/api/staff/report?date=${reportDate}`, { headers: { 'x-pin': staffPin } })
  assert.equal(response.status, 200)
  const report = await response.json()
  assert.equal(report.date, reportDate)
  assert.deepEqual(report.summary, {
    totalCheckIns: 0,
    completed: 0,
    skipped: 0,
    cancelled: 0,
    waiting: 0,
    called: 0,
    active: 0,
    walkIns: 0,
    priorityPatients: 0,
    averageWaitMinutes: null,
    averageVisitMinutes: null,
    busiestHour: null
  })
  assert.deepEqual(report.tokens, [])
})

test('schema migration is repeatable and the status check accepts cancelled', async () => {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')
  await db.query(schema)
  await db.query(schema)
  const queueId = await queueForDate(clinicDate)
  const { rows: numberRows } = await db.query(
    'SELECT COALESCE(MAX(number),0)+1 AS number FROM tokens WHERE queue_id=$1', [queueId])
  const { rows } = await db.query(
    `INSERT INTO tokens(queue_id,number,name,status,walk_in)
     VALUES($1,$2,'migration fixture','cancelled',TRUE) RETURNING status,walk_in`,
    [queueId, numberRows[0].number])
  assert.equal(rows[0].status, 'cancelled')
  assert.equal(rows[0].walk_in, true)

  const client = await db.connect()
  const schemaName = `queue_migration_${randomUUID().replace(/-/g, '')}`
  const quotedSchema = `"${schemaName}"`
  let created = false
  try {
    await client.query(`CREATE SCHEMA ${quotedSchema}`)
    created = true
    await client.query(`SET search_path TO ${quotedSchema}`)
    await client.query(schema)
    await client.query(schema)
    const { rows: clinicRows } = await client.query(
      `INSERT INTO clinics(name) VALUES('fresh schema fixture') RETURNING id`)
    const { rows: queueRows } = await client.query(
      'INSERT INTO queues(clinic_id) VALUES($1) RETURNING id', [clinicRows[0].id])
    const { rows: freshRows } = await client.query(
      `INSERT INTO tokens(queue_id,number,name,status,walk_in)
       VALUES($1,1,'fresh schema fixture','cancelled',TRUE) RETURNING status,walk_in`,
      [queueRows[0].id])
    assert.equal(freshRows[0].status, 'cancelled')
    assert.equal(freshRows[0].walk_in, true)
  } finally {
    try {
      if (created) await client.query(`DROP SCHEMA ${quotedSchema} CASCADE`)
    } finally {
      client.release()
    }
  }
})

test('existing database migration replaces one-queue-per-date uniqueness', async () => {
  const client = await db.connect()
  const schemaName = `queue_legacy_${randomUUID().replace(/-/g, '')}`
  const quotedSchema = `"${schemaName}"`
  let created = false
  try {
    await client.query(`CREATE SCHEMA ${quotedSchema}`)
    created = true
    await client.query(`SET search_path TO ${quotedSchema}`)
    await client.query(`
      CREATE TABLE clinics(id SERIAL PRIMARY KEY,name TEXT NOT NULL);
      CREATE TABLE clinic_day_state(
        clinic_id INT PRIMARY KEY REFERENCES clinics ON DELETE CASCADE,
        active_date DATE NOT NULL
      );
      CREATE TABLE queues(
        id SERIAL PRIMARY KEY,
        clinic_id INT NOT NULL REFERENCES clinics,
        date DATE NOT NULL DEFAULT CURRENT_DATE,
        last_token INT NOT NULL DEFAULT 0,
        CONSTRAINT queues_clinic_id_date_key UNIQUE(clinic_id,date)
      );
      CREATE TABLE tokens(
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        queue_id INT NOT NULL REFERENCES queues,
        number INT NOT NULL,
        name TEXT NOT NULL,
        phone TEXT,
        status TEXT NOT NULL DEFAULT 'waiting'
          CHECK(status IN ('waiting','called','done','skipped')),
        created_at TIMESTAMPTZ DEFAULT now(),
        called_at TIMESTAMPTZ,
        done_at TIMESTAMPTZ,
        UNIQUE(queue_id,number)
      );
    `)
    await client.query(schema)
    await client.query(schema)
    const { rows: clinicRows } = await client.query(
      `INSERT INTO clinics(name) VALUES('legacy schema fixture') RETURNING id`)
    const clinicId = clinicRows[0].id
    await client.query(
      `INSERT INTO queues(clinic_id,date,batch_number) VALUES($1,CURRENT_DATE,1),($1,CURRENT_DATE,2)`,
      [clinicId])
    const { rows } = await client.query(
      `INSERT INTO tokens(queue_id,number,name,status)
       SELECT id,1,'legacy cancellation fixture','cancelled'
       FROM queues WHERE clinic_id=$1 AND batch_number=2 RETURNING status`,
      [clinicId])
    assert.equal(rows[0].status, 'cancelled')
  } finally {
    try {
      if (created) await client.query(`DROP SCHEMA ${quotedSchema} CASCADE`)
    } finally {
      client.release()
    }
  }
})

test('patients can separately opt in to push alerts when their token is called', async () => {
  const configResponse = await request('/api/push/key')
  const config = await configResponse.json()
  assert.equal(configResponse.status, 200)
  assert.equal(config.publicKey, testPushKeys.publicKey)

  const patient = await join('call alert patient', randomUUID())
  const subscription = {
    endpoint: 'https://push.example.invalid/subscription',
    keys: { p256dh: 'test-p256dh', auth: 'test-auth' }
  }
  const response = await request(`/api/tokens/${patient.id}/push-subscription`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription, callAlert: true })
  })
  assert.equal(response.status, 200)
  const saved = await db.query(
    'SELECT call_alert_enabled,call_alert_sent_at,travel_minutes FROM tokens WHERE id=$1',
    [patient.id])
  assert.equal(saved.rows[0].call_alert_enabled, true)
  assert.equal(saved.rows[0].call_alert_sent_at, null)
  assert.equal(saved.rows[0].travel_minutes, null)
})

test('queue reset can be repeated the same day and downloads a formatted workbook for the active batch', async () => {
  const patient = await join('End Day, Patient', randomUUID(), '555-0199')
  const { rows: otherClinicRows } = await db.query(
    `INSERT INTO clinics(name) VALUES('end day isolation fixture') RETURNING id`)
  const otherClinicId = otherClinicRows[0].id
  foreignClinicIds.add(otherClinicId)
  const { rows: otherQueueRows } = await db.query(
    `INSERT INTO queues(clinic_id,date) VALUES($1,$2::date) RETURNING id`,
    [otherClinicId, clinicDate])
  await db.query(
    `INSERT INTO tokens(queue_id,number,name,phone) VALUES($1,1,'Foreign clinic patient','555-0000')`,
    [otherQueueRows[0].id])

  const commandId = randomUUID()
  commandIds.add(commandId)
  const payload = { commandId, expectedDate: clinicDate, expectedBatch: 1 }
  const wrongPin = await staffPost('/api/staff/reset-queue', payload, 'incorrect-pin')
  assert.equal(wrongPin.status, 401)

  const response = await staffPost('/api/staff/reset-queue', payload)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/)
  assert.match(response.headers.get('content-disposition'), new RegExp(`pulse-queue-report-${clinicDate}-batch-1\\.xlsx`))
  assert.equal(response.headers.get('x-clinic-next-date'), clinicDate)
  assert.equal(response.headers.get('x-clinic-next-batch'), '2')
  const firstBatchWorkbook = new ExcelJS.Workbook()
  await firstBatchWorkbook.xlsx.load(Buffer.from(await response.arrayBuffer()))
  const firstBatchTokens = firstBatchWorkbook.getWorksheet('Tokens')
  assert.equal(firstBatchTokens.getCell('C3').value, 'End Day, Patient')
  assert.equal(firstBatchTokens.getCell('D3').value, '555-0199')
  assert.equal(firstBatchTokens.getCell('D3').type, ExcelJS.ValueType.String)
  assert.equal(firstBatchTokens.getColumn(4).width, 18)
  assert.doesNotMatch(JSON.stringify(firstBatchTokens.getSheetValues()), /Foreign clinic patient/)

  const retained = await db.query('SELECT status FROM tokens WHERE id=$1', [patient.id])
  assert.equal(retained.rows[0].status, 'waiting')
  const clinicResponse = await request('/api/clinic')
  const activeClinic = await clinicResponse.json()
  assert.equal(activeClinic.date, clinicDate)
  assert.equal(activeClinic.batch, 2)
  const emptyQueue = await staffQueue()
  assert.equal(emptyQueue.date, clinicDate)
  assert.equal(emptyQueue.batch, 2)
  assert.deepEqual(emptyQueue.list, [])
  const displayResponse = await request('/api/display')
  const display = await displayResponse.json()
  assert.equal(display.date, clinicDate)
  assert.equal(display.batch, 2)
  assert.equal(display.currentNumber, null)
  assert.equal(display.waitingCount, 0)

  const retry = await staffPost('/api/staff/reset-queue', payload)
  assert.equal(retry.status, 200)
  const retryWorkbook = new ExcelJS.Workbook()
  await retryWorkbook.xlsx.load(Buffer.from(await retry.arrayBuffer()))
  assert.equal(retryWorkbook.getWorksheet('Tokens').getCell('C3').value, 'End Day, Patient')
  assert.equal((await (await request('/api/clinic')).json()).batch, 2)

  const walkInKey = randomUUID()
  const nextDayWalkIn = await staffPost('/api/staff/walk-ins', {
    name: 'Batch two patient',
    key: walkInKey
  })
  assert.equal(nextDayWalkIn.status, 200)
  assert.equal((await nextDayWalkIn.json()).number, 1)

  const secondResetId = randomUUID()
  commandIds.add(secondResetId)
  const secondReset = await staffPost('/api/staff/reset-queue', {
    commandId: secondResetId,
    expectedDate: clinicDate,
    expectedBatch: 2
  })
  assert.equal(secondReset.status, 200)
  assert.match(secondReset.headers.get('content-type'), /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/)
  assert.equal(secondReset.headers.get('x-clinic-next-date'), clinicDate)
  assert.equal(secondReset.headers.get('x-clinic-next-batch'), '3')
  const secondBatchWorkbook = new ExcelJS.Workbook()
  await secondBatchWorkbook.xlsx.load(Buffer.from(await secondReset.arrayBuffer()))
  const secondBatchRows = secondBatchWorkbook.getWorksheet('Tokens').getSheetValues()
  assert.ok(JSON.stringify(secondBatchRows).includes('Batch two patient'))
  assert.ok(!JSON.stringify(secondBatchRows).includes('End Day, Patient'))
  const fullDayReportResponse = await request(`/api/staff/report?date=${clinicDate}`, {
    headers: { 'x-pin': staffPin }
  })
  const fullDayReport = await fullDayReportResponse.json()
  const fullDayCount = await db.query(
    `SELECT COUNT(*)::int AS count FROM tokens t JOIN queues q ON q.id=t.queue_id
     WHERE q.clinic_id=$1 AND q.date=$2::date`, [clinicId, clinicDate])
  assert.equal(fullDayReport.summary.totalCheckIns, fullDayCount.rows[0].count)
  assert.deepEqual((await staffQueue()).list, [])
  assert.equal((await (await request('/api/clinic')).json()).batch, 3)
})
