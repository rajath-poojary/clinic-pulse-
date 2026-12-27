import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { io } from 'socket.io-client'
import QRCode from 'qrcode'
import { listActions, removeAction, saveAction, updateAction } from './staffOutbox.js'
import './style.css'

const socket = io()
const EMPTY_QUEUE = {
  list: [], served: null, avg: null, estimateError: null, regularEstimateError: null, lateEstimateError: null,
  history: { sampleCount: 0, hourlySampleCount: 0, basedOn: null, serviceLow: null, serviceHigh: null }
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers }
  })
  const contentType = response.headers.get('content-type') || ''
  if (!contentType.toLowerCase().includes('json')) {
    throw Object.assign(
      new Error(`The clinic server returned a page instead of API data (HTTP ${response.status}). Restart or update the server, then refresh.`),
      { status: response.status }
    )
  }
  const data = await response.json()
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status, code: data.code })
  return data
}

function createCommandId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function decodeApplicationKey(value) {
  const padded = value + '='.repeat((4 - value.length % 4) % 4)
  const decoded = atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(decoded, character => character.charCodeAt(0))
}

function createRandom(seedValue) {
  let seed = seedValue == null ? crypto.getRandomValues(new Uint32Array(1))[0] : Number(seedValue) >>> 0
  const initialSeed = seed
  return {
    seed: initialSeed,
    next() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 4294967296
    }
  }
}

function simulatePolicy(patients, priorityFirst) {
  const waiting = []
  const waits = []
  let nextPatient = 0
  let clock = 0
  while (nextPatient < patients.length || waiting.length) {
    if (!waiting.length && nextPatient < patients.length) {
      clock = Math.max(clock, patients[nextPatient].arrival)
    }
    while (nextPatient < patients.length && patients[nextPatient].arrival <= clock) {
      waiting.push(patients[nextPatient])
      nextPatient += 1
    }
    waiting.sort((left, right) => {
      if (priorityFirst && left.priority !== right.priority) return Number(right.priority) - Number(left.priority)
      return left.arrival - right.arrival || left.number - right.number
    })
    const patient = waiting.shift()
    waits.push(clock - patient.arrival)
    clock += patient.service
  }
  waits.sort((left, right) => left - right)
  return {
    average: waits.reduce((sum, wait) => sum + wait, 0) / waits.length,
    longest: waits[waits.length - 1] || 0,
    percentile95: waits[Math.min(waits.length - 1, Math.ceil(waits.length * 0.95) - 1)] || 0
  }
}

function QueueSimulator({ authorized, history }) {
  const [config, setConfig] = useState({
    patients: '200', arrivalsPerHour: '', priorityPercent: '', serviceLow: '', serviceHigh: '', seed: ''
  })
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [running, setRunning] = useState(false)

  function setField(event) {
    setConfig(current => ({ ...current, [event.target.name]: event.target.value }))
  }

  function runSimulation(event) {
    event.preventDefault()
    setError('')
    setResult(null)
    const count = Number(config.patients)
    const arrivalRate = Number(config.arrivalsPerHour)
    const priorityPercent = Number(config.priorityPercent)
    const serviceLow = config.serviceLow === '' ? Number(history?.serviceLow) : Number(config.serviceLow)
    const serviceHigh = config.serviceHigh === '' ? Number(history?.serviceHigh) : Number(config.serviceHigh)
    if (!Number.isInteger(count) || count < 1 || count > 5000) return setError('Choose between 1 and 5,000 simulated patients.')
    if (!Number.isFinite(arrivalRate) || arrivalRate <= 0) return setError('Enter an arrival rate greater than zero.')
    if (!Number.isFinite(priorityPercent) || priorityPercent < 0 || priorityPercent > 100) return setError('Set the priority share between 0 and 100%.')
    if (!Number.isFinite(serviceLow) || !Number.isFinite(serviceHigh) || serviceLow <= 0 || serviceHigh < serviceLow) {
      return setError('Enter valid service-time bounds or complete enough visits to use historical bounds.')
    }

    setRunning(true)
    window.setTimeout(() => {
      try {
        const random = createRandom(config.seed === '' ? null : config.seed)
        const ratePerMinute = arrivalRate / 60
        let arrival = 0
        const patients = Array.from({ length: count }, (_, index) => {
          if (index > 0) arrival += -Math.log(1 - random.next()) / ratePerMinute
          return {
            number: index + 1,
            arrival,
            service: serviceLow + random.next() * (serviceHigh - serviceLow),
            priority: random.next() * 100 < priorityPercent
          }
        })
        setResult({
          patients: count,
          seed: random.seed,
          fifo: simulatePolicy(patients, false),
          priority: simulatePolicy(patients, true)
        })
      } catch (simulationError) {
        setError(simulationError.message)
      } finally {
        setRunning(false)
      }
    }, 0)
  }

  return <article className="panel simulator-panel" id="queue-lab">
    <div className="panel-heading">
    <div><div className="eyebrow">05 / QUEUE LAB</div><h2>Try a different <i>flow.</i></h2></div>
      <span className="heading-icon">⌁</span>
    </div>
    {!authorized ? <div className="simulator-locked"><span>⌑</span><p>Unlock the staff desk to run a private queue simulation.</p></div> : <>
      <p className="simulator-intro">
        Compare first-in, first-out with priority triage. This simulation stays in your browser and never creates clinic tokens.
      </p>
      <form className="simulator-form" onSubmit={runSimulation}>
        <label>PATIENTS<input name="patients" type="number" min="1" max="5000" value={config.patients} onChange={setField} required /></label>
        <label>ARRIVALS / HOUR<input name="arrivalsPerHour" type="number" min="0.1" step="any" value={config.arrivalsPerHour} onChange={setField} required /></label>
        <label>PRIORITY SHARE %<input name="priorityPercent" type="number" min="0" max="100" value={config.priorityPercent} onChange={setField} required /></label>
        <label>VISIT MINUTES · LOW<input name="serviceLow" type="number" min="0.1" step="any" value={config.serviceLow} onChange={setField} placeholder={history?.serviceLow == null ? 'Set manually' : `History: ${history.serviceLow.toFixed(1)}`} /></label>
        <label>VISIT MINUTES · HIGH<input name="serviceHigh" type="number" min="0.1" step="any" value={config.serviceHigh} onChange={setField} placeholder={history?.serviceHigh == null ? 'Set manually' : `History: ${history.serviceHigh.toFixed(1)}`} /></label>
        <label>RANDOM SEED · OPTIONAL<input name="seed" type="number" min="0" step="1" value={config.seed} onChange={setField} placeholder="Generate a new run" /></label>
        <button className="primary-button" disabled={running}>{running ? 'Running comparison…' : 'Run comparison'}<span>↗</span></button>
      </form>
      <p className="simulator-source">
        {history?.sampleCount
          ? `${history.sampleCount} real completed visits available · ${history.basedOn || 'clinic history'}`
          : 'No completed visits available yet; provide visit-time bounds to simulate.'}
      </p>
      {error && <p className="error-line" role="alert">{error}</p>}
      {result && <div className="simulator-results" aria-live="polite">
        <div className="simulation-meta">{result.patients.toLocaleString()} generated arrivals · seed {result.seed}</div>
        {[['FIFO', result.fifo], ['Priority first', result.priority]].map(([label, summary]) =>
          <section className="simulation-result" key={label}>
            <b>{label}</b>
            <span>Average wait <strong>{summary.average.toFixed(1)} min</strong></span>
            <span>Longest wait <strong>{summary.longest.toFixed(1)} min</strong></span>
            <span>95th percentile <strong>{summary.percentile95.toFixed(1)} min</strong></span>
          </section>)}
      </div>}
    </>}</article>
}

function PatientDisplay() {
  const [queue, setQueue] = useState({ currentNumber: null, nextNumber: null, waitingCount: 0 })
  const [online, setOnline] = useState(navigator.onLine && socket.connected)
  const [clinicTimezone, setClinicTimezone] = useState(null)
  const [clinicDate, setClinicDate] = useState(null)
  const [clinicBatch, setClinicBatch] = useState(1)
  const [voice, setVoice] = useState(false)
  const [voiceError, setVoiceError] = useState('')
  const previousNumber = useRef(null)
  const initialSnapshot = useRef(true)
  const voiceEnabled = useRef(false)
  const activeDate = useRef(null)
  const activeBatch = useRef(1)
  const queueDate = useRef(null)
  const queueBatch = useRef(1)

  function announce(text) {
    if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
      setVoiceError('Voice announcements are not supported in this browser.')
      return
    }
    try {
      const utterance = new SpeechSynthesisUtterance(text)
      utterance.onstart = () => setVoiceError('')
      utterance.onerror = event => {
        if (event.error === 'canceled' || event.error === 'interrupted') return
        console.error('Voice announcement failed:', event.error)
        setVoiceError('Voice could not play. Check this screen’s audio output.')
      }
      window.speechSynthesis.cancel()
      window.speechSynthesis.speak(utterance)
    } catch (error) {
      console.error('Unable to start voice announcement:', error)
      setVoiceError('Voice could not start. Check this screen’s audio output.')
    }
  }

  useEffect(() => {
    let active = true
    const update = data => {
      if (!active) return
      if (data.date && activeDate.current &&
          (data.date < activeDate.current ||
            (data.date === activeDate.current && data.batch < activeBatch.current))) return
      if (data.date) {
        activeDate.current = data.date
        activeBatch.current = data.batch || 1
        queueDate.current = data.date
        queueBatch.current = data.batch || 1
        setClinicDate(data.date)
        setClinicBatch(data.batch || 1)
      }
      setQueue(data)
      if (voiceEnabled.current && data.currentNumber != null &&
          (initialSnapshot.current || data.currentNumber !== previousNumber.current)) {
        announce(`Token ${data.currentNumber}, please come in.`)
      }
      previousNumber.current = data.currentNumber
      initialSnapshot.current = false
    }
    const subscribe = () => socket.emit('subscribe:display', () => {})
    const subscribeClinic = () => socket.emit('subscribe:clinic')
    const receiveQueueReset = data => {
      if (!data?.date || (activeDate.current &&
          (data.date < activeDate.current ||
            (data.date === activeDate.current && data.batch < activeBatch.current)))) return
      activeDate.current = data.date
      activeBatch.current = data.batch
      setClinicDate(data.date)
      setClinicBatch(data.batch)
      if (queueDate.current !== data.date || queueBatch.current !== data.batch) {
        queueDate.current = data.date
        queueBatch.current = data.batch
        previousNumber.current = null
        initialSnapshot.current = true
        setQueue(current => current.date === data.date
          && current.batch === data.batch
          ? current
          : { date: data.date, currentNumber: null, nextNumber: null, waitingCount: 0 })
      }
    }
    const connectionChanged = () => setOnline(navigator.onLine && socket.connected)
    api('/api/clinic').then(data => {
      if (active && (!activeDate.current || data.date > activeDate.current ||
          (data.date === activeDate.current && data.batch >= activeBatch.current))) {
        activeDate.current = data.date
        activeBatch.current = data.batch || 1
        setClinicDate(data.date)
        setClinicBatch(data.batch || 1)
      }
      if (active) setClinicTimezone(data.timezone)
    })
      .catch(error => console.error('Unable to load clinic time settings:', error))
    api('/api/display').then(update).catch(error => console.error('Unable to load display queue:', error))
    socket.on('display:update', update)
    socket.on('clinic:queue-reset', receiveQueueReset)
    socket.on('connect', subscribe)
    socket.on('connect', subscribeClinic)
    socket.on('connect', connectionChanged)
    socket.on('disconnect', connectionChanged)
    window.addEventListener('online', connectionChanged)
    window.addEventListener('offline', connectionChanged)
    if (socket.connected) {
      subscribe()
      subscribeClinic()
    }
    return () => {
      active = false
      socket.off('display:update', update)
      socket.off('clinic:queue-reset', receiveQueueReset)
      socket.off('connect', subscribe)
      socket.off('connect', subscribeClinic)
      socket.off('connect', connectionChanged)
      socket.off('disconnect', connectionChanged)
      window.removeEventListener('online', connectionChanged)
      window.removeEventListener('offline', connectionChanged)
      window.speechSynthesis?.cancel()
    }
  }, [])

  function toggleVoice() {
    const enabled = !voice
    voiceEnabled.current = enabled
    setVoice(enabled)
    setVoiceError('')
    if (enabled) {
      announce(queue.currentNumber == null
        ? 'Voice announcements enabled.'
        : `Token ${queue.currentNumber}, please come in.`)
    } else {
      window.speechSynthesis?.cancel()
    }
  }

  return <main className="tv-shell">
    <header className="tv-header"><a href="/">PULSE<span>✳</span></a><div className={`tv-live ${online ? '' : 'offline'}`}><i />{online ? 'LIVE QUEUE' : 'OFFLINE'}</div><time>{clinicDate
      ? new Intl.DateTimeFormat([], { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${clinicDate}T12:00:00.000Z`))
      : new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', timeZone: clinicTimezone || undefined })}</time></header>
    <section className="tv-now">
      <div className="tv-label"><span /> NOW SERVING</div>
      <div className="tv-number" key={queue.currentNumber ?? 'empty'}>{!online || queue.currentNumber == null ? '—' : String(queue.currentNumber).padStart(2, '0')}</div>
      <p>{!online ? 'Queue information will return when the connection is restored.' : queue.currentNumber == null ? 'Waiting for the next patient' : 'Please come to the front desk'}</p>
    </section>
    <section className="tv-next">
      <div><small>NEXT TOKEN</small><b>{!online || queue.nextNumber == null ? '—' : `#${queue.nextNumber}`}</b></div>
      <div><small>WAITING</small><b>{online ? queue.waitingCount : '—'}</b></div>
    </section>
    <footer className="tv-footer">
      <span>Keep your ticket nearby. We’ll call your number here.</span>
      {voiceError && <span className="tv-voice-error" role="alert">{voiceError}</span>}
      <button onClick={toggleVoice} aria-pressed={voice}
        disabled={!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined'}>
        {voice ? 'Turn voice off' : 'Enable voice announcements'}
      </button>
    </footer>
  </main>
}

function WalkInPanel({ authorized, pin, online, onAuthFailure }) {
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [requestKey, setRequestKey] = useState(() => createCommandId())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function addWalkIn(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const token = await api('/api/staff/walk-ins', {
        method: 'POST',
        headers: { 'x-pin': pin },
        body: JSON.stringify({ name, phone, key: requestKey })
      })
      setNotice(`Walk-in checked in as token #${token.number}.`)
      setName('')
      setPhone('')
      setRequestKey(createCommandId())
    } catch (requestError) {
      setError(requestError.message)
      if (requestError.status === 401 || requestError.status === 429) onAuthFailure(requestError)
    } finally {
      setBusy(false)
    }
  }

  return <article className="panel walk-in-panel">
    <div className="panel-heading"><div><div className="eyebrow">03 / WALK-IN DESK</div><h2>Check in a <i>walk-in.</i></h2></div><span className="heading-icon">＋</span></div>
    {!authorized
      ? <div className="simulator-locked"><span>⌑</span><p>Unlock the staff desk to add a walk-in.</p></div>
      : <form className="walk-in-form" onSubmit={addWalkIn}>
        <p className="simulator-intro">Create a token for someone at the front desk. Phone is optional.</p>
        <label htmlFor="walk-in-name">PATIENT NAME</label>
        <input id="walk-in-name" value={name} onChange={event => setName(event.target.value)} maxLength="60" required />
        <label htmlFor="walk-in-phone">PHONE <span>OPTIONAL</span></label>
        <input id="walk-in-phone" value={phone} onChange={event => setPhone(event.target.value)} inputMode="tel" maxLength="15" />
        <button className="primary-button" disabled={busy || !online}>{busy ? 'Adding walk-in…' : 'Add walk-in'}<span>↗</span></button>
        {!online && <p className="form-hint">Connect to the live queue to issue a token.</p>}
      </form>}
    {error && <p className="error-line" role="alert">{error}</p>}
    {notice && <p className="notice-line" role="status">{notice}</p>}
  </article>
}

function DailyReportPanel({ authorized, pin, today, refreshKey, onAuthFailure }) {
  const [reportDate, setReportDate] = useState('')
  const [report, setReport] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const previousToday = useRef(today)

  useEffect(() => {
    if (today && !reportDate) setReportDate(today)
    else if (today && previousToday.current && today !== previousToday.current) setReportDate(today)
    previousToday.current = today
  }, [reportDate, today])

  useEffect(() => {
    if (!authorized || !pin || !reportDate) {
      setReport(null)
      return undefined
    }
    let active = true
    setLoading(true)
    setReport(null)
    setError('')
    api(`/api/staff/report?date=${encodeURIComponent(reportDate)}`, {
      headers: { 'x-pin': pin }
    }).then(data => {
      if (active) setReport(data)
    }).catch(requestError => {
      if (active) {
        setReport(null)
        setError(requestError.message)
        if (requestError.status === 401 || requestError.status === 429) onAuthFailure(requestError)
      }
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [authorized, onAuthFailure, pin, reportDate, refreshKey])

  const summary = report?.summary
  const metrics = summary ? [
    ['Total check-ins', summary.totalCheckIns],
    ['Completed', summary.completed],
    ['Skipped', summary.skipped],
    ['Cancelled', summary.cancelled],
    ['Waiting', summary.waiting],
    ['Called', summary.called],
    ['Still waiting or called', summary.active],
    ['Walk-ins', summary.walkIns],
    ['Priority patients', summary.priorityPatients],
    ['Average wait', summary.averageWaitMinutes == null ? 'No data' : `${Number(summary.averageWaitMinutes).toFixed(1)} min`],
    ['Average visit', summary.averageVisitMinutes == null ? 'No data' : `${Number(summary.averageVisitMinutes).toFixed(1)} min`],
    ['Busiest hour', summary.busiestHour == null
      ? 'No data'
      : `${String(summary.busiestHour).padStart(2, '0')}:00–${String(summary.busiestHour).padStart(2, '0')}:59`]
  ] : []

  function downloadCsv() {
    if (!report) return
    const columns = [
      ['batch_number', token => token.batchNumber],
      ['token_number', token => token.number],
      ['status', token => token.status],
      ['priority', token => token.priority ? 'yes' : 'no'],
      ['walk_in', token => token.walkIn ? 'yes' : 'no'],
      ['checked_in_at', token => token.checkedInAt],
      ['called_at', token => token.calledAt],
      ['finished_at', token => token.finishedAt],
      ['wait_minutes', token => token.waitMinutes],
      ['visit_minutes', token => token.visitMinutes]
    ]
    const escape = value => `"${String(value ?? '').replace(/"/g, '""')}"`
    const csv = [
      columns.map(([header]) => escape(header)).join(','),
      ...report.tokens.map(token => columns.map(([, value]) => escape(value(token))).join(','))
    ].join('\r\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `pulse-daily-report-${report.date}.csv`
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  return <article className="panel daily-report-panel" id="daily-report">
    <div className="panel-heading"><div><div className="eyebrow">04 / DAY-END REVIEW</div><h2>Daily <i>report.</i></h2></div><span className="heading-icon">▤</span></div>
    {!authorized ? <div className="simulator-locked"><span>⌑</span><p>Unlock the staff desk to view daily reports.</p></div> : <>
      <div className="report-toolbar">
        <label htmlFor="report-date">REPORT DATE</label>
        <input id="report-date" type="date" value={reportDate} max={today || undefined}
          onChange={event => setReportDate(event.target.value)} />
        <div className="report-actions">
          <button className="report-button" disabled={!report || loading} onClick={downloadCsv}>Download CSV</button>
          <button className="report-button" disabled={!report || loading} onClick={() => window.print()}>Save as PDF</button>
        </div>
      </div>
      {loading && <p className="form-hint" role="status">Loading report…</p>}
      {error && <p className="error-line" role="alert">{error}</p>}
      {report && <div className="report-metrics" aria-live="polite">
        {metrics.map(([label, value]) => <div className="report-metric" key={label}>
          <small>{label}</small><b>{value}</b>
        </div>)}
      </div>}
      <div className="report-print-only">
        <h1>Pulse Clinic <span>Daily report</span></h1>
        <p>Clinic day: {report?.date || reportDate}</p>
        <div className="report-print-metrics">
          {metrics.map(([label, value]) => <div className="report-metric" key={label}>
            <small>{label}</small><b>{value}</b>
          </div>)}
        </div>
      </div>
    </>}
  </article>
}

function QueueResetPanel({ authorized, pin, today, batch, onBatchReset, onAuthFailure }) {
  const [busy, setBusy] = useState(false)
  const [serverOutdated, setServerOutdated] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const command = useRef(null)

  async function resetActiveQueue() {
    if (!today || busy) return
    if (!command.current || command.current.expectedDate !== today ||
        command.current.expectedBatch !== batch) {
      command.current = { commandId: createCommandId(), expectedDate: today, expectedBatch: batch }
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch('/api/staff/reset-queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-pin': pin },
        body: JSON.stringify(command.current)
      })
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || ''
        if (!contentType.toLowerCase().includes('json')) {
          throw new Error(`The clinic server returned a page instead of the batch report (HTTP ${response.status}). Restart or update the server, then refresh.`)
        }
        const data = await response.json()
        const message = response.status === 404 && data.error === 'API endpoint not found.'
          ? 'This server does not have the new reset API. The queue was not changed; restart the updated server, then refresh.'
          : data.error || 'Unable to reset the active queue.'
        const requestError = Object.assign(new Error(message), {
          status: response.status,
          code: data.code
        })
        throw requestError
      }
      const nextDate = response.headers.get('x-clinic-next-date')
      const nextBatch = Number(response.headers.get('x-clinic-next-batch'))
      if (!nextDate || !Number.isInteger(nextBatch)) {
        throw new Error('The server response did not confirm the active queue batch. Check the queue before retrying.')
      }
      const contentType = response.headers.get('content-type') || ''
      if (!contentType.toLowerCase().includes('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')) {
        command.current = null
        setServerOutdated(true)
        onBatchReset(nextDate, nextBatch)
        setError(`Queue reset to batch ${nextBatch}, but the server returned the old report format. Further resets are disabled until you restart the updated server.`)
        return
      }
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `pulse-queue-report-${today}-batch-${batch}.xlsx`
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 0)
      command.current = null
      onBatchReset(nextDate, nextBatch)
      setNotice(`Batch ${batch} Excel report downloaded. The queue is reset to #1 for today.`)
    } catch (requestError) {
      setError(requestError.message)
      if (requestError.status === 401 || requestError.status === 429) onAuthFailure(requestError)
    } finally {
      setBusy(false)
    }
  }

  return <article className="panel end-day-panel">
    <div className="panel-heading">
      <div><div className="eyebrow">06 / RESET ACTIVE QUEUE</div><h2>Start fresh, <i>anytime.</i></h2></div>
      <span className="heading-icon">↗</span>
    </div>
    {!authorized
      ? <div className="simulator-locked"><span>⌑</span><p>Unlock the staff desk to reset the active queue.</p></div>
      : <>
        <p className="simulator-intro">Download a formatted Excel report for the active batch, including patient names and phone numbers, then reset token numbering to #1 for a fresh queue today. Earlier batches stay saved for history; keep the downloaded file private.</p>
        <button className="end-day-button" disabled={busy || !today || serverOutdated} onClick={resetActiveQueue}>
          {busy ? 'Preparing report…' : 'Download Excel & reset queue'}<span>↗</span>
        </button>
      </>}
    {error && <p className="error-line" role="alert">{error}</p>}
    {notice && <p className="notice-line" role="status">{notice}</p>}
  </article>
}

function App({ staffPage }) {
  const [tokenId, setTokenId] = useState(localStorage.getItem('token'))
  const [ticket, setTicket] = useState(null)
  const [callAlert, setCallAlert] = useState(null)
  const [queue, setQueue] = useState(EMPTY_QUEUE)
  const [pin, setPin] = useState('')
  const [pinInput, setPinInput] = useState('')
  const [staffAuthorized, setStaffAuthorized] = useState(false)
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [callAlertEnabled, setCallAlertEnabled] = useState(false)
  const [pushConfig, setPushConfig] = useState({ publicKey: null })
  const [pushConfigLoaded, setPushConfigLoaded] = useState(false)
  const [pushConfigError, setPushConfigError] = useState(false)
  const [joinKey, setJoinKey] = useState(() => createCommandId())
  const [qr, setQr] = useState('')
  const [error, setError] = useState('')
  const [staffError, setStaffError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [online, setOnline] = useState(navigator.onLine && socket.connected)
  const [search, setSearch] = useState('')
  const [clock, setClock] = useState(new Date())
  const [clinicTimezone, setClinicTimezone] = useState(null)
  const [clinicDate, setClinicDate] = useState(null)
  const [clinicBatch, setClinicBatch] = useState(1)
  const clinicState = useRef({ date: null, batch: 1 })
  const queueListRef = useRef(null)
  const queueRowPositions = useRef(new Map())
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [outbox, setOutbox] = useState([])
  const [syncingActions, setSyncingActions] = useState(false)
  const syncing = useRef(false)
  const alertedCallTicket = useRef(null)
  const staffAuthFailed = useCallback(authError => {
    setStaffAuthorized(false)
    setPin('')
    setPinInput('')
    setQueue(EMPTY_QUEUE)
    setStaffError(authError.message)
    socket.emit('unsubscribe:staff')
  }, [])
  const loadQueue = useCallback(async () => {
    if (!staffPage || !pin) return
    try {
      const data = await api('/api/staff/queue', { headers: { 'x-pin': pin } })
      setQueue(data)
      setStaffError('')
    } catch (loadError) {
      setStaffError(loadError.message)
      if (loadError.status === 401 || loadError.status === 429) {
        setStaffAuthorized(false)
        setPin('')
        setQueue(EMPTY_QUEUE)
        socket.emit('unsubscribe:staff')
      }
    }
  }, [pin, staffPage])

  const refreshOutbox = useCallback(async () => {
    const actions = await listActions()
    setOutbox(actions)
    return actions
  }, [])

  const clearTicket = useCallback(() => {
    localStorage.removeItem('token')
    setTokenId(null)
    setTicket(null)
    setCallAlert(null)
    setConfirmCancel(false)
    alertedCallTicket.current = null
    setNotice('Ready for the next visit.')
  }, [])

  const updateCallAlert = useCallback(data => {
    if (data.status === 'called') {
      if (alertedCallTicket.current !== data.id) {
        alertedCallTicket.current = data.id
        setCallAlert({ number: data.number })
      }
    } else if (alertedCallTicket.current === data.id) {
      alertedCallTicket.current = null
      setCallAlert(null)
    }
  }, [])

  const flushOutbox = useCallback(async () => {
    if (!staffAuthorized || !pin || !navigator.onLine || syncing.current) return
    syncing.current = true
    setSyncingActions(true)
    try {
      const actions = await refreshOutbox()
      if (actions.some(action => action.state === 'conflict')) return
      for (const action of actions) {
        if (action.state !== 'pending') continue
        const endpoint = action.kind === 'priority'
          ? `/api/staff/priority/${action.targetId}`
          : action.kind === 'undo-skip'
            ? `/api/staff/undo-skip/${action.targetId}`
            : `/api/staff/${action.kind}`
        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(), 15000)
        try {
          await api(endpoint, {
            method: 'POST',
            headers: { 'x-pin': pin },
            body: JSON.stringify(action.body),
            signal: controller.signal
          })
          await removeAction(action.commandId)
          await refreshOutbox()
        } catch (requestError) {
          if (requestError.status === 409) {
            await updateAction({ ...action, state: 'conflict', error: requestError.message })
            await refreshOutbox()
            setStaffError(`${requestError.message} The saved action needs your review.`)
          } else if (requestError.status === 401 || requestError.status === 429) {
            setStaffAuthorized(false)
            setPin('')
            setStaffError(requestError.message)
          } else {
            const message = requestError.name === 'AbortError'
              ? 'The queue server did not respond within 15 seconds.'
              : requestError.message
            setStaffError(`${message} The action remains saved for retry.`)
          }
          break
        } finally {
          clearTimeout(timeoutId)
        }
      }
      await loadQueue()
    } catch (storageError) {
      setStaffError(storageError.message)
    } finally {
      syncing.current = false
      setSyncingActions(false)
    }
  }, [loadQueue, pin, refreshOutbox, staffAuthorized])

  useEffect(() => {
    let active = true
    if (staffPage) {
      QRCode.toDataURL(location.origin, {
        width: 240, margin: 1, color: { dark: '#10211f', light: '#ffffff' }
      }).then(value => { if (active) setQr(value) })
        .catch(error => console.error('Unable to generate the check-in QR code:', error))
    } else {
      api('/api/push/key').then(data => {
        if (active) {
          setPushConfig(data)
          setPushConfigLoaded(true)
        }
      }).catch(error => {
        console.error('Unable to load push configuration:', error)
        if (active) {
          setPushConfigLoaded(true)
          setPushConfigError(true)
        }
      })
    }
    api('/api/clinic').then(data => {
      if (active) {
        setClinicTimezone(data.timezone)
        const current = clinicState.current
        if (!current.date || data.date > current.date ||
            (data.date === current.date && data.batch >= current.batch)) {
          clinicState.current = { date: data.date, batch: data.batch || 1 }
          setClinicDate(data.date)
          setClinicBatch(data.batch || 1)
        }
      }
    }).catch(error => console.error('Unable to load clinic time settings:', error))
    const timer = setInterval(() => setClock(new Date()), 1000)
    const connectionChanged = () => setOnline(navigator.onLine && socket.connected)
    window.addEventListener('online', connectionChanged)
    window.addEventListener('offline', connectionChanged)
    socket.on('connect', connectionChanged)
    socket.on('disconnect', connectionChanged)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('online', connectionChanged)
      window.removeEventListener('offline', connectionChanged)
      socket.off('connect', connectionChanged)
      socket.off('disconnect', connectionChanged)
    }
  }, [staffPage])

  useEffect(() => {
    if (!staffPage) return undefined
    const receiveQueue = data => {
      const current = clinicState.current
      if (data.date && current.date &&
          (data.date < current.date ||
            (data.date === current.date && data.batch < current.batch))) return
      if (data.date && (data.date !== current.date || data.batch !== current.batch)) {
        clinicState.current = { date: data.date, batch: data.batch || 1 }
        setClinicDate(data.date)
        setClinicBatch(data.batch || 1)
      }
      setQueue(data)
    }
    socket.on('queue:update', receiveQueue)
    return () => socket.off('queue:update', receiveQueue)
  }, [staffPage])

  useEffect(() => {
    const receiveQueueReset = data => {
      if (!data?.date) return
      const current = clinicState.current
      if (current.date && (data.date < current.date ||
          (data.date === current.date && data.batch < current.batch))) return
      clinicState.current = { date: data.date, batch: data.batch }
      setClinicDate(data.date)
      setClinicBatch(data.batch)
      if (staffPage) setQueue(currentQueue => currentQueue.date === data.date &&
        currentQueue.batch === data.batch ? currentQueue : EMPTY_QUEUE)
      if (!staffPage && !tokenId) {
        setNotice('The active queue was reset. You can check in again.')
      } else if (!staffPage) {
        api(`/api/tokens/${tokenId}`).then(currentTicket => {
          if (currentTicket.date === data.date && currentTicket.batch >= data.batch) {
            setTicket(currentTicket)
            return
          }
          clearTicket()
          setNotice('The active queue was reset. You can check in again.')
        }).catch(requestError => {
          if (requestError.status === 404) {
            clearTicket()
            setNotice('The active queue was reset. You can check in again.')
          } else setError(requestError.message)
        })
      }
    }
    const subscribe = () => socket.emit('subscribe:clinic')
    socket.on('clinic:queue-reset', receiveQueueReset)
    socket.on('connect', subscribe)
    if (socket.connected) subscribe()
    return () => {
      socket.off('clinic:queue-reset', receiveQueueReset)
      socket.off('connect', subscribe)
    }
  }, [clearTicket, staffPage, tokenId])

  useEffect(() => {
    if (staffPage) return undefined
    const receiveTicket = data => {
      if (data.id !== tokenId) return
      if (staffAuthorized && data.status === 'done') {
        clearTicket()
        setError('')
        return
      }
      updateCallAlert(data)
      setTicket(data)
      setError('')
    }
    const receiveRecall = data => {
      if (data.id !== tokenId) return
      alertedCallTicket.current = data.id
      setCallAlert({ number: data.number })
    }
    socket.on('ticket:update', receiveTicket)
    socket.on('ticket:recall', receiveRecall)
    return () => {
      socket.off('ticket:update', receiveTicket)
      socket.off('ticket:recall', receiveRecall)
    }
  }, [clearTicket, staffAuthorized, staffPage, tokenId, updateCallAlert])

  useEffect(() => {
    if (staffPage) return undefined
    if (!tokenId) {
      setTicket(null)
      return undefined
    }
    let active = true
    const subscribe = () => socket.emit('subscribe:ticket', tokenId, result => {
      if (!result?.ok && active) setError(result?.error || 'Unable to subscribe to ticket updates.')
    })
    api(`/api/tokens/${tokenId}`)
      .then(data => {
        if (!active) return
        if (staffAuthorized && data.status === 'done') clearTicket()
        else {
          updateCallAlert(data)
          setTicket(data)
        }
        setError('')
      })
      .catch(loadError => {
        if (!active) return
        if (loadError.status === 404) {
          localStorage.removeItem('token')
          setTokenId(null)
          setTicket(null)
        } else setError('Live updates paused. Your place is safe.')
      })
    socket.on('connect', subscribe)
    if (socket.connected) subscribe()
    return () => {
      active = false
      socket.off('connect', subscribe)
    }
  }, [clearTicket, staffAuthorized, staffPage, tokenId, updateCallAlert])

  useEffect(() => {
    if (!staffPage) return undefined
    if (!pin) return undefined
    setStaffAuthorized(false)
    const subscribe = () => socket.emit('subscribe:staff', pin, result => {
      if (!result?.ok) {
        setStaffAuthorized(false)
        setPin('')
        socket.emit('unsubscribe:staff')
        setStaffError(result?.error || 'Staff access was denied.')
        return
      }
      setStaffAuthorized(true)
      setStaffError('')
      loadQueue()
      flushOutbox()
    })
    socket.on('connect', subscribe)
    if (socket.connected) subscribe()
    return () => socket.off('connect', subscribe)
  }, [flushOutbox, loadQueue, pin, staffPage])

  useEffect(() => {
    if (!staffPage) return
    refreshOutbox().catch(storageError => setStaffError(storageError.message))
  }, [refreshOutbox, staffPage])

  useEffect(() => {
    if (staffPage && staffAuthorized && online) flushOutbox()
  }, [flushOutbox, online, staffAuthorized, staffPage])

  async function preparePushSubscription() {
    if (!pushConfig.publicKey || !('serviceWorker' in navigator) ||
        !('PushManager' in window) || !('Notification' in window)) {
      throw new Error('Push alerts are unavailable in this browser or are not configured by the clinic.')
    }
    let permission = Notification.permission
    if (permission === 'default') permission = await Notification.requestPermission()
    if (permission !== 'granted') throw new Error('Notification permission was not granted.')
    const registration = await navigator.serviceWorker.ready
    const subscription = await registration.pushManager.getSubscription() ||
      await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: decodeApplicationKey(pushConfig.publicKey)
      })
    return subscription.toJSON()
  }

  async function joinQueue(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    let subscription = null
    let pushIssue = ''
    if (callAlertEnabled) {
      try { subscription = await preparePushSubscription() }
      catch (pushError) { pushIssue = pushError.message }
    }
    try {
      const data = await api('/api/tokens', {
        method: 'POST',
        body: JSON.stringify({
          name, phone, key: joinKey
        })
      })
      localStorage.setItem('token', data.id)
      setTokenId(data.id)
      setJoinKey(createCommandId())
      setNotice('You’re checked in. Your place is saved on this device.')
      setName('')
      setPhone('')
      if (subscription) {
        try {
          await api(`/api/tokens/${data.id}/push-subscription`, {
            method: 'PUT', body: JSON.stringify({ subscription, callAlert: callAlertEnabled })
          })
          setNotice('Check-in saved. You’ll get a browser alert when your token is called.')
        } catch (subscriptionError) {
          pushIssue = subscriptionError.message
        }
      }
      if (pushIssue) setError(`Check-in saved, but the call-up alert could not be enabled: ${pushIssue}`)
    } catch (joinError) {
      setError(joinError.message)
    } finally {
      setBusy(false)
    }
  }

  async function markLate() {
    if (!ticket?.id) return
    setBusy(true)
    setError('')
    try {
      await api(`/api/tokens/${ticket.id}/late`, { method: 'POST' })
      setNotice('Your place has moved back in the queue.')
    } catch (lateError) {
      setError(lateError.message)
    } finally {
      setBusy(false)
    }
  }

  async function cancelToken() {
    if (!ticket?.id) return
    setBusy(true)
    setError('')
    try {
      await api(`/api/tokens/${ticket.id}/cancel`, { method: 'POST' })
      setTicket(current => current?.id === ticket.id ? { ...current, status: 'cancelled' } : current)
      updateCallAlert({ id: ticket.id, status: 'cancelled' })
      setConfirmCancel(false)
      setNotice('Your token has been cancelled.')
    } catch (cancelError) {
      setError(cancelError.message)
    } finally {
      setBusy(false)
    }
  }

  async function queueStaffAction(kind, person) {
    const commandId = createCommandId()
    const action = kind === 'priority'
      ? {
          commandId, kind, targetId: person.id,
          body: {
            commandId,
            priority: !Boolean(person.priority),
            expectedPriority: Boolean(person.priority)
          },
          state: 'pending', error: null, createdAt: Date.now()
        }
      : kind === 'undo-skip'
        ? {
            commandId, kind, targetId: person.id,
            body: { commandId, expectedStatus: 'skipped' },
            state: 'pending', error: null, createdAt: Date.now()
          }
      : {
          commandId, kind, targetId: null,
          body: { commandId, expectedCurrentId: person?.id ?? null },
          state: 'pending', error: null, createdAt: Date.now()
        }
    try {
      await saveAction(action)
      await refreshOutbox()
      if (!navigator.onLine) {
        setStaffError('Saved on this device. It will sync when you are online and the staff PIN is unlocked.')
        return
      }
      await flushOutbox()
    } catch (actionError) {
      setStaffError(`Could not save the staff action: ${actionError.message}`)
    }
  }

  async function dismissConflict(commandId) {
    try {
      await removeAction(commandId)
      await refreshOutbox()
      setStaffError('')
    } catch (storageError) {
      setStaffError(storageError.message)
    }
  }

  function unlockDesk(event) {
    event.preventDefault()
    setStaffError('')
    setPin(pinInput)
  }

  function lockDesk() {
    setStaffAuthorized(false)
    setPin('')
    setPinInput('')
    setQueue(EMPTY_QUEUE)
    socket.emit('unsubscribe:staff')
  }

  const pendingActions = outbox.filter(action => action.state === 'pending')
  const conflictedActions = outbox.filter(action => action.state === 'conflict')
  const canQueueNextAfterFinish = pendingActions.length === 1 &&
    pendingActions[0].kind === 'complete' && conflictedActions.length === 0
  const staffActionsBlocked = pendingActions.length > 0 || conflictedActions.length > 0
  const pendingFinishIds = new Set(pendingActions
    .filter(action => action.kind === 'complete')
    .map(action => action.body.expectedCurrentId))
  const queueCurrent = staffAuthorized ? queue.list.find(person => person.status === 'called') : null
  const current = queueCurrent && !pendingFinishIds.has(queueCurrent.id) ? queueCurrent : null
  const waiting = staffAuthorized ? queue.list.filter(person => person.status === 'waiting') : []
  const skipped = staffAuthorized ? queue.list.filter(person => person.status === 'skipped') : []
  const locallyFinishingTicket = Boolean(
    staffAuthorized && ticket?.id && pendingFinishIds.has(ticket.id)
  )
  const nowServing = staffAuthorized ? current?.number ?? null : ticket?.serving ?? null
  const nowPerson = staffAuthorized
    ? current?.name ?? 'All caught up'
    : ticket?.serving ? 'Currently in consultation' : 'Unlock desk to view'
  const nowStatus = staffAuthorized
    ? current ? 'IN CONSULTATION' : 'NEXT PATIENT SOON'
    : ticket?.serving ? 'IN CONSULTATION' : 'DESK VIEW LOCKED'
  const filtered = waiting.filter(person =>
    `${person.name} ${person.number} ${person.phone || ''}`.toLowerCase().includes(search.toLowerCase()))
  const queueOrderKey = filtered.map(person => person.id).join('|')
  useLayoutEffect(() => {
    const list = queueListRef.current
    if (!list) {
      queueRowPositions.current = new Map()
      return
    }

    const nextPositions = new Map()
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    for (const row of list.querySelectorAll('[data-queue-key]')) {
      const key = row.dataset.queueKey
      const top = row.getBoundingClientRect().top
      const previousTop = queueRowPositions.current.get(key)
      if (!reducedMotion && previousTop != null && previousTop !== top && typeof row.animate === 'function') {
        row.animate(
          [{ transform: `translateY(${previousTop - top}px)` }, { transform: 'translateY(0)' }],
          { duration: 240, easing: 'ease-out' }
        )
      }
      nextPositions.set(key, top)
    }
    queueRowPositions.current = nextPositions
  }, [queueOrderKey])
  const queueSummary = staffAuthorized
    ? waiting.length ? `#${waiting[0].number} · ${waiting[0].name}` : 'No one waiting'
    : ticket?.status === 'waiting' ? ticket.ahead ? `${ticket.ahead} ahead of your token` : 'You’re next in line'
      : ticket?.status === 'called' ? 'You’re being seen' : 'Unlock the staff desk to view'
  const statusMessage = ticket && ({
    called: 'You’re up. Please head to the front desk.',
    done: 'Visit complete. Take good care.',
    skipped: 'Please check in with the front desk.',
    cancelled: 'This token was cancelled. You can check in again whenever you’re ready.',
    waiting: ticket.ahead === 0 ? 'You’re next in line.' : `${ticket.ahead} ${ticket.ahead === 1 ? 'person' : 'people'} ahead of you.`
  })[ticket.status]
  const ticketProgress = ticket?.status === 'waiting'
    ? 100 / (Math.max(0, Number(ticket.ahead) || 0) + 1)
    : 100
  const actionLabels = {
    next: 'Call next patient',
    complete: 'Finish visit',
    skip: 'Skip patient',
    recall: 'Recall patient',
    'undo-skip': 'Undo skip',
    priority: 'Priority change'
  }
  const pendingActionName = pendingActions.length === 1
    ? actionLabels[pendingActions[0].kind] || 'Staff action'
    : null
  const finishThenNextPending = pendingActions.length === 2 &&
    pendingActions[0].kind === 'complete' && pendingActions[1].kind === 'next' &&
    conflictedActions.length === 0
  const outboxTitle = conflictedActions.length
    ? 'Action needs review'
    : finishThenNextPending
      ? 'Finish, then call next saved'
      : pendingActions.length
        ? pendingActionName ? `${pendingActionName} saved` : `${pendingActions.length} actions saved`
        : 'Action needs review'
  const outboxMessage = conflictedActions.length
    ? 'Resolve the conflict below; queued actions will wait until it is reviewed.'
    : pendingActions.length
      ? finishThenNextPending
        ? syncingActions
          ? 'Syncing Finish first; the next patient will be called after it succeeds.'
          : online
            ? 'Call next is already queued after Finish. Retry sync below; do not press Call next again.'
            : 'Both actions are queued in order and will sync when the network returns.'
        : online
          ? syncingActions
            ? 'Syncing safely with the live queue.'
            : 'Saved actions have not synced yet. Retry sync below.'
          : `${pendingActionName || 'Saved actions'} will sync when the network and staff connection return.`
      : 'Resolve or discard this action before continuing.'

  return <div className={staffPage ? 'app-shell staff-app' : 'app-shell patient-app'}>
    {!staffPage && callAlert && <aside className="turn-alert" role="alert" aria-atomic="true">
      <div className="turn-alert-top"><span>YOUR TURN · TOKEN #{callAlert.number}</span>
        <button className="turn-alert-close" aria-label="Dismiss your turn notification" onClick={() => setCallAlert(null)}>×</button>
      </div>
      <strong>It’s your turn!</strong>
      <p>Your token is being called. Please come to the front desk now.</p>
      <button className="turn-alert-confirm" onClick={() => setCallAlert(null)}>Got it <span>↗</span></button>
    </aside>}
    <div className="ambient ambient-one" /><div className="ambient ambient-two" />
    <header className="topbar">
      <a className="brand" href="/" aria-label="Pulse Clinic home">
        <span className="brand-mark"><span>✳</span></span>
        <span className="brand-name">pulse<span>.</span><small>CARE, IN RHYTHM</small></span>
      </a>
      <nav className="topbar-nav" aria-label={staffPage ? 'Staff sections' : 'Patient navigation'}>
        {staffPage
          ? <><a href="/">PATIENT</a><a href="#who-around">QUEUE</a><a href="#staff-desk">STAFF DESK</a><a href="#daily-report">REPORT</a><a href="/display">TV DISPLAY</a></>
          : <><a href="#patient-check-in">PATIENT</a><a href="/staff">STAFF LOGIN</a><a href="/display">TV DISPLAY</a></>}
      </nav>
      <div className="topbar-right"><span className={`connection ${online ? '' : 'offline'}`}><i />{online ? 'SYSTEM LIVE' : 'OFFLINE'}</span><time>{clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: clinicTimezone || undefined })}</time></div>
    </header>

    <main className="dashboard">
      <section className="welcome-row">
        <div><div className="eyebrow"><span className="eyebrow-line" />{staffPage ? ' STAFF OPERATIONS · LIVE QUEUE' : ' YOUR VISIT, WITHOUT THE WAITING ROOM'}</div>
          <h1>{staffPage ? <>Your team.<br /><span>In sync.</span></> : <>Good care.<br /><span>Better flow.</span></>}</h1>
          <p className="welcome-copy">{staffPage
            ? <>One connected view for your clinic’s live queue.<br />Call, prioritize, and keep visits moving.</>
            : <>A little more calm, a lot less guesswork.<br />Your place in line, in real time.</>}</p></div>
        <div className="date-chip"><span className="sun-icon">✳</span><span><b>{clinicDate
          ? new Intl.DateTimeFormat([], { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${clinicDate}T12:00:00.000Z`))
          : clock.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', timeZone: clinicTimezone || undefined })}</b><small>CLINIC DATE · LIVE QUEUE</small></span><span className="arrow-top">↗</span></div>
      </section>

      {staffPage && <section className="stats-strip" aria-label="Queue overview">
        <div className="stat-item"><span className="stat-icon lime">↗</span><div><small>NOW SERVING</small><b>{current ? `#${current.number}` : ticket?.serving ? `#${ticket.serving}` : '—'}</b></div></div>
        <div className="stat-rule" />
        <div className="stat-item"><span className="stat-icon lilac">◷</span><div><small>AVG. VISIT</small><b>{staffAuthorized ? queue.avg ?? '—' : '—'}<em>{!staffAuthorized ? ' staff only' : queue.avg == null ? ' no history' : ' min'}</em></b></div></div>
        <div className="stat-rule" />
        <div className="stat-item"><span className="stat-icon peach">♧</span><div><small>COMPLETED TODAY</small><b>{staffAuthorized ? queue.served ?? '—' : '—'}</b></div></div>
        {staffAuthorized && <>
          <div className="stat-rule" />
          <div className="stat-item"><span className="stat-icon lime">≈</span><div><small>WAIT ERROR · ON TIME</small><b>{queue.regularEstimateError == null ? '—' : `±${queue.regularEstimateError}`}<em>{queue.regularEstimateError == null ? ' no data' : ' min'}</em></b></div></div>
          <div className="stat-rule" />
          <div className="stat-item"><span className="stat-icon peach">↘</span><div><small>WAIT ERROR · LATE</small><b>{queue.lateEstimateError == null ? '—' : `±${queue.lateEstimateError}`}<em>{queue.lateEstimateError == null ? ' no data' : ' min'}</em></b></div></div>
        </>}
        <div className="stats-note"><span className="pulse-bars"><i /><i /><i /><i /><i /></span> A calmer kind of clinic visit</div>
      </section>}

      <section className={`main-grid ${staffPage ? 'staff-grid' : 'patient-grid'}`}>
        {!staffPage && <article className="panel checkin-panel" id="patient-check-in">
          <div className="panel-heading"><div><div className="eyebrow">01 / YOUR VISIT</div><h2>Your place, <i>secured.</i></h2></div><span className="heading-icon">↘</span></div>
          {ticket && !locallyFinishingTicket ? <div className={`ticket-card ticket-${ticket.status}`}>
            <div className="ticket-top"><span className="ticket-label">YOUR QUEUE PASS</span><span className={`status-pill ${ticket.status}`}><i />{ticket.status}</span></div>
            <div className="ticket-number">#<strong key={ticket.number}>{ticket.number}</strong></div>
            <p className="ticket-message">{statusMessage}</p>
            <div className={`ticket-progress ticket-progress-${ticket.status}`} style={{ '--ticket-progress': `${ticketProgress}%` }} aria-hidden="true"><span /></div>
            {ticket.status === 'waiting' && <>
              <div className="wait-estimate">
                <span>◷</span><span>EST. WAIT <b>{ticket.waitMin == null ? 'COLLECTING HISTORY' : `${ticket.waitMin}–${ticket.waitMax} MIN`}</b></span>
                <span className="wait-ahead">{ticket.ahead} ahead</span>
              </div>
              {!ticket.lateUsed && <button className="late-button" disabled={busy || !online} onClick={markLate}>I’m running late <span>↘</span></button>}
              {ticket.lateUsed && <p className="late-confirmation">Your queue position was adjusted once.</p>}
              {!confirmCancel
                ? <button className="cancel-token-button" disabled={busy || !online} onClick={() => setConfirmCancel(true)}>Cancel my token</button>
                : <div className="cancel-confirm" role="group" aria-label="Confirm token cancellation">
                  <p>Cancel your place in today’s queue? This can’t be undone.</p>
                  <div><button type="button" className="keep-token-button" disabled={busy} onClick={() => setConfirmCancel(false)}>Keep my token</button>
                    <button type="button" className="confirm-cancel-button" disabled={busy || !online} onClick={cancelToken}>{busy ? 'Cancelling…' : 'Yes, cancel'}</button></div>
                </div>}
            </>}
            <div className="ticket-footer"><span>↻ Updates automatically</span>{['done', 'skipped', 'cancelled'].includes(ticket.status) && <button className="text-button" onClick={clearTicket}>New visit ↗</button>}</div>
          </div> : <form className="checkin-form" onSubmit={joinQueue}>
            <p className="form-intro">Check in and make yourself comfortable.<br />We’ll keep your spot warm.</p>
            <label htmlFor="patient-name">YOUR NAME</label>
            <input id="patient-name" value={name} onChange={event => setName(event.target.value)} placeholder="Enter your name" maxLength="60" required />
            <label htmlFor="patient-phone">PHONE <span>OPTIONAL · FOR THE CARE TEAM</span></label>
            <input id="patient-phone" value={phone} onChange={event => setPhone(event.target.value)} placeholder="Enter phone number" inputMode="tel" maxLength="15" />
            {pushConfig.publicKey && <div className="push-alert-fields">
              <label className="push-opt-in"><input type="checkbox" checked={callAlertEnabled} onChange={event => setCallAlertEnabled(event.target.checked)} /> Notify me when staff calls my token</label>
              <small className="push-note">Call alerts can arrive while this website is closed, if your browser and device support notifications.</small>
            </div>}
            {pushConfigLoaded && !pushConfig.publicKey && <p className="push-unavailable">
              {pushConfigError
                ? 'Background notification settings could not be loaded. The on-screen call alert still works while this page is open.'
                : 'Background notifications are not enabled for this clinic. The on-screen call alert still works while this page is open.'}
            </p>}
            <button className="primary-button" disabled={busy}>{busy ? 'Saving your place…' : 'Get in the queue'}<span>↗</span></button>
            <div className="privacy-note"><span>✳</span> Your place is saved on this device</div>
          </form>}
          {error && <p className="error-line" role="alert">{error}</p>}
          {notice && <p className="notice-line" role="status">{notice}</p>}
        </article>}

        {!staffPage && <article className="panel now-panel">
          <div className="panel-heading"><div><div className="eyebrow">02 / AT THE DESK</div><h2>The <i>now</i> moment.</h2></div><span className="on-air"><i /> ON AIR</span></div>
          <div className="now-card">
            <div className="now-card-top"><span>CURRENTLY WITH THE CARE TEAM</span><span className="sparkle">✳</span></div>
            <div className="now-number" key={nowServing ?? 'empty'}>{nowServing == null ? '––' : String(nowServing).padStart(2, '0')}</div>
            <div className="now-person">{nowPerson}</div>
            <div className="now-bottom"><span className="now-indicator"><i /> {nowStatus}</span><span>FRONT DESK&nbsp; ↗</span></div>
          </div>
          <div className="next-up"><span className="next-icon">↗</span><span><small>{staffAuthorized ? 'UP NEXT' : 'YOUR QUEUE'}</small><b>{queueSummary}</b></span><span className="next-count">{staffAuthorized ? `${waiting.length} waiting` : ticket?.status === 'waiting' ? `#${ticket.number}` : 'Live queue'}</span></div>
          <div className="callout"><span className="callout-mark">✳</span><p><b>Heads up, neighbor.</b> We’ll call your number right here. No need to hover.</p><span>✦</span></div>
        </article>}

        {staffPage && <article className="panel desk-panel" id="staff-desk">
          <div className="panel-heading"><div><div className="eyebrow">01 / TEAM CONSOLE</div><h2>Front desk, <i>in sync.</i></h2></div><span className="heading-icon">⌘</span></div>
          {!staffAuthorized ? <form className="unlock-form" onSubmit={unlockDesk}>
            <div className="lock-badge">⌑</div><div><b>Your team’s controls</b><p>Use your clinic staff PIN or passphrase. Production requires at least 12 characters.</p></div>
            <div className="unlock-input"><input aria-label="Staff PIN or passphrase" type="password" autoCapitalize="off" spellCheck="false" value={pinInput} onChange={event => setPinInput(event.target.value)} placeholder="Enter staff PIN or passphrase" /><button className="unlock-button">Unlock ↗</button></div>
          </form> : <div className="staff-controls">
            <div className="staff-current-card" aria-live="polite">
              <span className="staff-current-label">NOW SERVING</span>
              <div className="staff-current-content">
                <strong>{current ? `#${current.number}` : '—'}</strong>
                <span><b>{current?.name ?? 'No patient called'}</b><small>{current ? 'IN CONSULTATION' : 'READY FOR NEXT'}</small></span>
              </div>
            </div>
            <div className="staff-ready"><span className="staff-check">✓</span><span><b>{online ? 'Desk is connected' : 'Offline desk mode'}</b><small>Actions are saved locally and checked against the live queue before sync.</small></span><button className="lock-button" onClick={lockDesk}>Lock</button></div>
            <div className="action-row"><button className="primary-button call-button" disabled={!waiting.length || Boolean(current) || (staffActionsBlocked && !canQueueNextAfterFinish)} onClick={() => queueStaffAction('next', current)}>Call next patient <span>↗</span></button>{current && <button className="complete-button" disabled={staffActionsBlocked} onClick={() => queueStaffAction('complete', current)}>Finish visit</button>}{current && <button className="recall-button" disabled={staffActionsBlocked} onClick={() => queueStaffAction('recall', current)}>Recall</button>}<button className="skip-button" disabled={staffActionsBlocked || !current} onClick={() => queueStaffAction('skip', current)}>Skip</button></div>
            {current && waiting.length > 0 && <p className="action-hint">Finish or skip the active visit first; then Call next will be available.</p>}
          </div>}
          {staffError && <p className="error-line" role="alert">{staffError}</p>}
          {staffAuthorized && outbox.length > 0 && <div className="outbox-panel" aria-live="polite">
            <div><b>{outboxTitle}</b><span>{outboxMessage}</span></div>
            {conflictedActions.map(action => <div className="outbox-conflict" key={action.commandId}>
              <span>{action.error}</span><button onClick={() => dismissConflict(action.commandId)}>Discard</button>
            </div>)}
            {pendingActions.length > 0 && conflictedActions.length === 0 && <button
              className="outbox-retry"
              disabled={!online || syncingActions}
              onClick={() => flushOutbox()}
            >{syncingActions ? 'Syncing…' : online ? 'Retry sync' : 'Waiting for connection'}</button>}
          </div>}
          {qr && <div className="qr-invite">
            <div className="qr-frame"><img src={qr} alt="Scan to open the patient check-in page" /></div>
            <div className="qr-copy"><small>THE SHORTCUT TO A BETTER VISIT</small><b>Scan to check in.</b><span>One scan and you’re on your way.</span><span className="qr-link">{location.host} <i>↗</i></span></div>
            <span className="qr-flower">✳</span>
          </div>}
        </article>}

        {staffPage && <article className="panel queue-panel" id="who-around">
          <div className="panel-heading"><div><div className="eyebrow">02 / THE FLOW</div><h2>Who’s <i>around.</i></h2></div><span className="queue-total">{staffAuthorized ? waiting.length.toString().padStart(2, '0') : '—'}<small> IN LINE</small></span></div>
          <label className="search-box"><span>⌕</span><input aria-label="Search waiting patients" value={search} onChange={event => setSearch(event.target.value)} placeholder="Find a name, phone, or token" /><kbd>⌘ K</kbd></label>
          <div className="queue-list" ref={queueListRef}>
            {filtered.length ? filtered.map((person, index) => <div className={`queue-person ${person.priority ? 'priority' : ''}`} data-queue-key={person.id} key={person.id}>
              <span className="queue-position">{String(index + 1).padStart(2, '0')}</span><span className="queue-avatar">{person.name.trim().charAt(0).toUpperCase()}</span>
              <span className="queue-name"><b>{person.name}</b><small>{person.priority ? 'HIGH PRIORITY' : 'CHECKED IN'}{person.phone ? ` · ${person.phone}` : ''}{person.lateUsed ? ' · LATE ADJUSTMENT' : ''}</small></span><span className="queue-token">#{person.number}</span>
              {staffAuthorized && <button className={`priority-button ${person.priority ? 'priority-active' : ''}`} disabled={staffActionsBlocked} aria-label={person.priority ? `Remove emergency priority from ${person.name}` : `Mark ${person.name} as high priority`} onClick={() => queueStaffAction('priority', person)}>{person.priority ? 'Clear priority' : 'Mark urgent'}</button>}
            </div>) : <div className="empty-queue"><span>✳</span><b>{search ? 'No match in the queue.' : staffAuthorized ? 'A little room to breathe.' : 'The desk view is private.'}</b><small>{search ? 'Try another name, phone, or token.' : staffAuthorized ? 'No one waiting right now.' : 'Unlock team controls to see the live line.'}</small></div>}
          </div>
          <div className="queue-footer"><span><i /> PRIORITY PATIENTS MOVE FIRST</span><span>{online ? 'LIVE' : 'OFFLINE'}</span></div>
          {skipped.length > 0 && <section className="skipped-section" aria-label="Skipped patients today">
            <div className="skipped-heading"><span>SKIPPED TODAY</span><b>{skipped.length}</b></div>
            <div className="skipped-list">{skipped.map(person => <div className="skipped-person" key={person.id}>
              <span><b>#{person.number} · {person.name}</b><small>Skipped from today’s queue</small></span>
              <button className="undo-skip-button" disabled={staffActionsBlocked}
                aria-label={`Undo skip for token #${person.number}`}
                onClick={() => queueStaffAction('undo-skip', person)}>Undo skip</button>
            </div>)}</div>
          </section>}
        </article>}

        {staffPage && <WalkInPanel authorized={staffAuthorized} pin={pin} online={online} onAuthFailure={staffAuthFailed} />}
        {staffPage && <DailyReportPanel authorized={staffAuthorized} pin={pin} today={clinicDate} refreshKey={queue} onAuthFailure={staffAuthFailed} />}
        {staffPage && <QueueSimulator authorized={staffAuthorized} history={queue.history} />}
      </section>

      {staffPage && <QueueResetPanel
        authorized={staffAuthorized}
        pin={pin}
        today={clinicDate}
        batch={clinicBatch}
        onBatchReset={(date, batch) => {
          clinicState.current = { date, batch }
          setClinicDate(date)
          setClinicBatch(batch)
          setQueue(EMPTY_QUEUE)
        }}
        onAuthFailure={staffAuthFailed}
      />}

      <footer className="page-footer"><span><span className="footer-flower">✳</span> PULSE <i>·</i> CARE THAT KEEPS MOVING</span><span>MADE FOR PEOPLE, NOT WAITING ROOMS <b>✳</b></span><a href={staffPage ? '/' : '/display'}>{staffPage ? 'PATIENT CHECK-IN ↗' : 'TV DISPLAY ↗'}</a></footer>
    </main>
  </div>
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js')
    .catch(error => console.error('Unable to register offline support:', error))
}

const route = location.pathname
createRoot(document.getElementById('root')).render(
  route === '/display' ? <PatientDisplay />
    : route === '/staff' ? <App staffPage />
      : route === '/' ? <App staffPage={false} />
        : <main className="tv-shell"><h1>Page not found</h1><a href="/">Patient check-in</a></main>
)
