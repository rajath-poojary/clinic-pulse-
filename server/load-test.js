const { randomUUID } = require('node:crypto')
const { spawn } = require('node:child_process')
const net = require('node:net')
const { performance } = require('node:perf_hooks')
const { setTimeout: delay } = require('node:timers/promises')
const { Pool } = require('pg')
const { io } = require('socket.io-client')

const clientCount = Number.parseInt(process.argv[2] || '500', 10)
const databaseUrl = process.env.DATABASE_URL || 'postgres://postgres:dev@localhost:5432/queue'
const timezone = 'UTC'
const db = new Pool({ connectionString: databaseUrl, options: `-c TimeZone=${timezone}` })
const clients = []
let clinicId
let serverProcess
let baseUrl
let serverOutput = ''
let exitCode = 0

if (!Number.isInteger(clientCount) || clientCount < 1 || clientCount > 5000) {
  throw new Error('Choose a client count between 1 and 5,000.')
}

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

async function request(path, options) {
  return fetch(`${baseUrl}${path}`, options)
}

async function waitForServer() {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null) throw new Error(`Load-test server exited early: ${serverOutput}`)
    try {
      const response = await request('/api/display')
      if (response.ok) return
    } catch {}
    await delay(100)
  }
  throw new Error(`Load-test server did not become ready: ${serverOutput}`)
}

function connectAndSubscribe(tokenId) {
  return new Promise((resolve, reject) => {
    const socket = io(baseUrl, { transports: ['websocket'], reconnection: false, timeout: 15000 })
    clients.push(socket)
    let settled = false
    let received = false
    const timeout = setTimeout(() => finish(new Error('Socket subscription timed out.')), 20000)

    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (error) {
        socket.disconnect()
        reject(error)
      } else resolve({ socket, tokenId })
    }

    socket.on('ticket:update', ticket => {
      if (triggerAt === null || received || ticket.id !== tokenId) return
      received = true
      receivedTokenIds.add(tokenId)
      deliveryTimes.push(performance.now() - triggerAt)
    })
    socket.once('connect_error', error => finish(error))
    socket.once('connect', () => {
      socket.emit('subscribe:ticket', tokenId, result => {
        if (!result?.ok) finish(new Error(result?.error || 'Ticket subscription failed.'))
        else finish()
      })
    })
  })
}

let triggerAt = null
const receivedTokenIds = new Set()
const deliveryTimes = []

function percentile(values, fraction) {
  const index = Math.min(values.length - 1, Math.ceil(values.length * fraction) - 1)
  return values[index]
}

async function run() {
  const { rows: clinicRows } = await db.query(
    'INSERT INTO clinics(name) VALUES($1) RETURNING id', [`Load test ${randomUUID()}`])
  clinicId = clinicRows[0].id
  const port = await reservePort()
  baseUrl = `http://127.0.0.1:${port}`
  serverProcess = spawn(process.execPath, ['index.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      CLINIC_ID: String(clinicId),
      CLINIC_TIMEZONE: timezone,
      DATABASE_URL: databaseUrl,
      NODE_ENV: 'test',
      PORT: String(port),
      STAFF_PIN: `load-${randomUUID()}`
    },
    windowsHide: true
  })
  serverProcess.stdout.on('data', data => { serverOutput += data.toString() })
  serverProcess.stderr.on('data', data => { serverOutput += data.toString() })
  await waitForServer()

  const { rows: queueRows } = await db.query(
    `INSERT INTO queues(clinic_id,date) VALUES($1,CURRENT_DATE)
     ON CONFLICT(clinic_id,date) DO UPDATE SET clinic_id=EXCLUDED.clinic_id
     RETURNING id`, [clinicId])
  const queueId = queueRows[0].id
  const { rows: tokens } = await db.query(
    `INSERT INTO tokens(queue_id,number,name,queue_position)
     SELECT $1,series.number,'Load test patient '||series.number,series.number
     FROM generate_series(1,$2::int) AS series(number)
     RETURNING id,number`, [queueId, clientCount])
  await db.query('UPDATE queues SET last_token=$2 WHERE id=$1', [queueId, clientCount])

  const results = await Promise.allSettled(tokens.map(token => connectAndSubscribe(token.id)))
  const subscribed = results.filter(result => result.status === 'fulfilled').map(result => result.value)
  const connectionFailures = results.length - subscribed.length
  if (!subscribed.length) throw new Error('No load-test clients subscribed successfully.')

  const target = tokens[tokens.length - 1]
  triggerAt = performance.now()
  const actionResponse = await request(`/api/tokens/${target.id}/late`, { method: 'POST' })
  const actionDuration = performance.now() - triggerAt
  if (!actionResponse.ok) {
    throw new Error(`Queue update failed with HTTP ${actionResponse.status}: ${await actionResponse.text()}`)
  }

  const deliveryDeadline = Date.now() + 20000
  while (receivedTokenIds.size < subscribed.length && Date.now() < deliveryDeadline) {
    await delay(50)
  }
  deliveryTimes.sort((left, right) => left - right)
  const delivered = receivedTokenIds.size
  const deliveryErrorRate = (subscribed.length - delivered + connectionFailures) / clientCount

  console.log(`Clients requested: ${clientCount}`)
  console.log(`Connected and subscribed: ${subscribed.length}/${clientCount}`)
  console.log(`Connection failures: ${connectionFailures}`)
  console.log(`Queue action: HTTP ${actionResponse.status} in ${actionDuration.toFixed(1)} ms`)
  console.log(`Ticket updates delivered: ${delivered}/${clientCount}`)
  console.log(`Update latency from action start: p50 ${percentile(deliveryTimes, 0.5)?.toFixed(1) ?? 'n/a'} ms; p95 ${percentile(deliveryTimes, 0.95)?.toFixed(1) ?? 'n/a'} ms; max ${deliveryTimes.at(-1)?.toFixed(1) ?? 'n/a'} ms`)
  console.log(`Delivery error rate: ${(deliveryErrorRate * 100).toFixed(2)}%`)

  if (connectionFailures || delivered !== clientCount) exitCode = 1
}

async function cleanup() {
  try {
    for (const socket of clients) socket.disconnect()
    if (serverProcess && serverProcess.exitCode === null && serverProcess.signalCode === null) {
      const stopped = new Promise(resolve => serverProcess.once('exit', () => resolve(true)))
      serverProcess.kill()
      const didStop = await Promise.race([stopped, delay(5000).then(() => false)])
      if (!didStop && serverProcess.exitCode === null && serverProcess.signalCode === null) {
        throw new Error('Load-test server did not shut down.')
      }
    }
    if (clinicId) {
      await db.query('DELETE FROM tokens WHERE queue_id IN (SELECT id FROM queues WHERE clinic_id=$1)', [clinicId])
      await db.query('DELETE FROM queues WHERE clinic_id=$1', [clinicId])
      await db.query('DELETE FROM clinics WHERE id=$1', [clinicId])
    }
  } finally {
    await db.end()
  }
}

run()
  .catch(error => {
    console.error(error)
    exitCode = 1
  })
  .finally(() => cleanup().catch(error => {
    console.error('Load-test cleanup failed:', error)
    exitCode = 1
  }).finally(() => {
    process.exitCode = exitCode
  }))
