const test = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const net = require('node:net')
const { Pool } = require('pg')
const { randomUUID } = require('node:crypto')
const webpush = require('web-push')

const testTimezone = new Date().getUTCHours() < 10 ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati'
const testPushKeys = webpush.generateVAPIDKeys()
const db = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:dev@localhost:5432/queue',
  options: `-c TimeZone=${testTimezone}`
})
const staffPin = `test-${randomUUID()}`
const commandIds = new Set()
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

test('failed staff PIN attempts are temporarily locked out', async () => {
  const attempts = []
  for (let index = 0; index < 5; index += 1) {
    attempts.push(await request('/api/staff/queue', { headers: { 'x-pin': `wrong-${index}` } }))
  }
  assert.deepEqual(attempts.map(response => response.status), [401, 401, 401, 401, 429])
  const locked = await request('/api/staff/queue', { headers: { 'x-pin': staffPin } })
  assert.equal(locked.status, 200)
  const nextWrongAttempt = await request('/api/staff/queue', { headers: { 'x-pin': 'still-wrong' } })
  assert.equal(nextWrongAttempt.status, 401)
})

test('production startup requires an explicit non-default PIN and clinic timezone', async () => {
  const missingPin = await runProductionStart({})
  assert.equal(missingPin.exitCode, 1)
  assert.match(missingPin.output, /Set a non-default STAFF_PIN/)

  const defaultPin = await runProductionStart({ STAFF_PIN: '1234', CLINIC_TIMEZONE: testTimezone })
  assert.equal(defaultPin.exitCode, 1)
  assert.match(defaultPin.output, /Set a non-default STAFF_PIN/)

  const missingTimezone = await runProductionStart({ STAFF_PIN: 'production-test-pin' })
  assert.equal(missingTimezone.exitCode, 1)
  assert.match(missingTimezone.output, /Set CLINIC_TIMEZONE/)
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
