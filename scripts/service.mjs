// Local desktop lifecycle. Never terminate an unverified PID, and never
// launch a new database owner until the previous managed instance has exited.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { uptime } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

const root = fileURLToPath(new URL('../', import.meta.url))
const port = Number(process.env.WORKBENCH_PORT ?? 4317)
const command = process.argv[2] ?? 'status'
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid WORKBENCH_PORT')
if (!['start','stop','restart','status','recover'].includes(command)) throw Error('Use start, stop, restart, status or recover')
const directory = resolve(root, 'data')
const stateFile = resolve(directory, 'service-' + port + '.json')
const lockFile = stateFile + '.lock'
const pauseFile = stateFile + '.paused'
const logFile = resolve(directory, 'service-' + port + '.log')
const origin = 'http://127.0.0.1:' + port
const bootTime = () => Date.now() - uptime() * 1000
const sameBoot = record => Number.isFinite(record?.boot) && Math.abs(record.boot - bootTime()) < 10000
function alive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code !== 'ESRCH' }
}
async function readRecord(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
async function recoveryPaused() {
  try { await readFile(pauseFile); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
async function resumeRecovery() {
  try { await unlink(pauseFile) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
async function request(record, action = 'status') {
  try {
    const response = await fetch(origin + '/api/local-service/' + action, {
      method: action === 'stop' ? 'POST' : 'GET',
      headers: record?.token ? { Authorization: 'Bearer ' + record.token } : {},
      signal: AbortSignal.timeout(1200), redirect: 'error',
    })
    if (!response.ok) { await response.body?.cancel(); return { state: 'unmanaged', status: response.status } }
    const body = await response.json()
    if (!record || body.pid !== record.pid ||
        (action === 'status' ? body.application !== 'Agentlivecanvas' : body.stopping !== true)) {
      return { state: 'unmanaged' }
    }
    return { state: 'managed', ...body }
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return { state: 'offline' }
    return { state: 'unreachable', reason: error.message }
  }
}
async function waitFor(fn, message, duration = 18000) {
  const end = Date.now() + duration
  do {
    const result = await fn()
    if (result) return result
    await sleep(180)
  } while (Date.now() < end)
  throw Error(message + '\nLog: ' + logFile)
}
async function writeRecord(record) {
  const temp = stateFile + '.' + process.pid + '.tmp'
  await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
  await rename(temp, stateFile)
}
async function stop() {
  const record = await readRecord(stateFile), current = await request(record)
  if (current.state === 'offline') {
    if (sameBoot(record) && alive(record.pid)) throw Error('Previous instance is still alive but not listening; inspect the service log.')
    console.log('Agentlivecanvas is stopped.')
    return
  }
  if (current.state !== 'managed') throw Error('Port ' + port + ' belongs to an unmanaged or unresponsive service. Stop that instance explicitly; no PID was terminated.')
  const accepted = await request(record, 'stop')
  if (accepted.state !== 'managed') throw Error('The managed instance did not acknowledge shutdown.')
  await waitFor(async () => !alive(record.pid) && (await request(record)).state === 'offline',
    'Shutdown has not completed. The old process was not force-killed.')
  console.log('Agentlivecanvas stopped.')
}
async function start() {
  const previous = await readRecord(stateFile), current = await request(previous)
  if (current.state === 'managed') {
    console.log('Agentlivecanvas already running, PID ' + current.pid + ' ' + origin)
    return
  }
  if (current.state !== 'offline') throw Error('Port ' + port + ' is occupied or unresponsive. No second instance was started.')
  if (sameBoot(previous) && alive(previous.pid)) throw Error('Previous process is still alive. No second database owner was started.')
  const token = randomBytes(32).toString('hex')
  const log = await open(logFile, 'a')
  let child, failure
  try {
    child = spawn(process.execPath, [resolve(root,'server.mjs')], {
      cwd: root, detached: true, windowsHide: true, stdio: ['ignore',log.fd,log.fd],
      env: { ...process.env, WORKBENCH_PORT: String(port), WORKBENCH_LOCAL_SERVICE_TOKEN: token },
    })
    child.on('error', error => { failure = error })
    child.unref()
  } finally { await log.close() }
  if (!child.pid) throw failure ?? Error('Could not launch Agentlivecanvas')
  const record = { token, pid: child.pid, boot: bootTime() }
  await writeRecord(record)
  await waitFor(async () => {
    if (failure) throw failure
    if (!alive(record.pid)) throw Error('Agentlivecanvas exited during startup. Log: ' + logFile)
    const result = await request(record)
    return result.state === 'managed' ? result : false
  }, 'Agentlivecanvas did not become ready.')
  console.log('Agentlivecanvas running, PID ' + record.pid + ' ' + origin)
}
await mkdir(directory, { recursive: true })
if (command === 'status') {
  const record = await readRecord(stateFile), current = await request(record)
  console.log('Agentlivecanvas:', current.state, current.pid ?? '', origin)
  if (current.state !== 'managed') process.exitCode = 1
} else {
  // Serialize start/stop/restart; a crashed launcher leaves a reclaimable lock.
  let lock
  try {
    try { lock = await open(lockFile, 'wx', 0o600) }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      const existing = await readRecord(lockFile)
      if (!existing || (sameBoot(existing) && alive(existing.pid))) throw Error('Another lifecycle command is active.')
      await unlink(lockFile)
      lock = await open(lockFile, 'wx', 0o600)
    }
    await lock.writeFile(JSON.stringify({ pid: process.pid, boot: bootTime() }))
    if (command === 'stop' || command === 'restart') await stop()
    if (command === 'stop') await writeFile(pauseFile, 'Stopped by user\n', { mode: 0o600 })
    if (command === 'start' || command === 'restart') {
      await resumeRecovery()
      await start()
    }
    if (command === 'recover') {
      if (await recoveryPaused()) console.log('Automatic recovery paused; use npm start to resume.')
      else await start()
    }
  } finally {
    if (lock) { await lock.close(); await unlink(lockFile) }
  }
}
