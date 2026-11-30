'use strict'
// The voice runtime as the host sees it: all the host knows of Python, uv, the models and the player.
//
//   createRuntime(ctx, { onState, onPlaying }) -> { state, install, cancel, remove, say, stop, sample, close }
//
// - One worker for the app (worker/speak_worker.py): this host connects to the socket, and when nobody serves it,
//   starts one through ctx.processes. Two windows starting at once is fine: the worker holds an OS lock, the second
//   one exits with LOCKED and its host connects to the first. The worker dies with the window that started it
//   (ctx.processes kills it when that host stops); the sound stops, and every other host reconnects or starts a new one
//   at once. Only a worker dying within 30 s of its start counts as a failure: the next start waits 1, 2, 4 ... 60 s
//   (reset after 5 minutes up), and the state says why meanwhile.
// - The worker's stdin stays open: it ends the worker when this host goes, even a SIGKILLed one (EOF).
// - say() never rejects: it resolves { result, reason? } (played, replaced, stopped, dropped, duplicate, failed).
//   Announcements not answered when the worker went are sent again to the next one (their key makes a repeat safe);
//   replies are not (the person has moved on), they resolve 'stopped'.
// - Install, cancel and remove work from any window: the install lock and the progress in ctx.appStorage tell the
//   other windows; markers on disk say what is installed, re-read every couple of seconds.

const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const pins = require('./pins')
const inst = require('./install')
const { findPlayer, preparePlayer } = require('./player')

const PROTOCOL = 1
const EXIT_LOCKED = 75
const KEY_PROGRESS = 'runtime.install'
const KEY_CANCEL = 'runtime.cancel'
const T = Object.freeze({
  backoffMin: 1000,
  backoffMax: 60000,
  earlyDeath: 30000, // a worker dying sooner than this after its start is a failure
  resetAfter: 5 * 60000,
  poll: 2000, // markers and the install lock
  pollInstalling: 1000, // another window's progress
  connectWait: 20000, // say() waits this long for the worker before it fails
  lockedRetries: 50, // a LOCKED exit: the other worker may still be binding
  lockedEvery: 100,
  progressEvery: 500,
  announcementMaxAge: 60000,
})
const ANNOUNCE = new Set(['inbox', 'calendar'])

function createRuntime(ctx, { onState, onPlaying } = {}, opts = {}) {
  const t = { ...T, ...(opts.timings || {}) }
  const plat = pins.platformOf(opts.facts || pins.hostFacts())
  const key = plat.key
  const L = key ? inst.layout(ctx.appDataDir, key, { tmpdir: opts.tmpdir }) : null
  const processes = ctx.processes
  const store = ctx.appStorage && typeof ctx.appStorage.get === 'function' ? ctx.appStorage : null
  const log = (ctx.log && typeof ctx.log.warn === 'function' ? ctx.log : null) || { info() {}, warn() {} }
  const player = key ? findPlayer({ platform: opts.platform || process.platform, PATH: process.env.PATH, systemRoot: process.env.SystemRoot, runDir: L.run, exists: opts.playerExists }) : { name: null }
  const workerDir = opts.workerDir || pins.WORKER_DIR
  const P = opts.pins || pins // tests: a fake download server's files

  const s = {
    closed: false,
    voices: { en: false, ru: false },
    job: null, // this window's install: { id, lang, abort, step, done, total, promise }
    foreign: null, // another window's: { lang, step, done, total }
    installError: null,
    workerError: null,
    worker: 'down',
    conn: null,
    connecting: false,
    up: false,
    workerVoices: null,
    child: null,
    spawnedAt: 0,
    backoff: 0,
    retryTimer: null,
    pollTimer: null,
    lockedTries: 0,
    removing: false,
    pending: new Map(), // id -> { msg, resolve, at }
    waiters: new Set(), // say() calls waiting for the worker
    last: '',
  }

  // ---------- state ----------

  function state() {
    const out = {
      phase: 'missing',
      voices: { ...s.voices },
      installing: null,
      worker: s.worker,
      player: player.name || null,
      supported: !!key,
    }
    const prog = s.job || s.foreign
    if (!key) return { ...out, phase: 'error', error: plat.reason, worker: 'down' }
    if (prog) {
      out.phase = 'installing'
      out.installing = { lang: prog.lang, step: prog.step || 'uv', done: prog.done, total: prog.total }
      return out
    }
    if (s.voices.en) {
      out.phase = 'ready'
      if (!player.name) return { ...out, phase: 'error', error: player.hint }
      if (s.workerError && !s.up) return { ...out, phase: 'error', error: s.workerError }
      if (s.installError) out.error = s.installError // a failed Russian install: English still works
      return out
    }
    if (s.installError) return { ...out, phase: 'error', error: s.installError }
    return out
  }

  function changed() {
    if (s.closed) return
    const now = JSON.stringify(state())
    if (now === s.last) return
    s.last = now
    try {
      if (onState) onState(state())
    } catch (e) {
      log.warn(`speak: state listener: ${e && e.message}`)
    }
  }

  // ---------- markers and other windows ----------

  async function poll() {
    if (s.closed || !key) return
    const before = s.voices.en
    s.voices = { en: !!inst.installed(L, 'en', key, P), ru: !!inst.installed(L, 'ru', key, P) }
    if (!s.job) {
      const holder = inst.lockHolder(L)
      if (holder && store) {
        let p = null
        try {
          p = await store.get(KEY_PROGRESS)
        } catch {}
        s.foreign = p && p.id === holder.id ? { lang: p.lang, step: p.step, done: p.done, total: p.total } : { lang: holder.lang, step: 'uv' }
      } else s.foreign = holder ? { lang: holder.lang, step: 'uv' } : null
    }
    if (s.voices.en && !before) s.installError = null
    if (!s.voices.en) {
      // Removed from another window: our worker (if we own it) goes too, and nothing starts until an install.
      if (s.child) s.child.kill()
      if (s.conn) disconnect()
    }
    if (s.voices.en) ensureWorker()
    // A worker started before Russian was installed has no Silero: ask it to go; the next one is started with it.
    if (s.up && s.voices.ru && s.workerVoices && !s.workerVoices.ru) send({ op: 'quit' })
    changed()
    schedulePoll()
  }

  function schedulePoll() {
    clearTimeout(s.pollTimer)
    if (s.closed || !key) return
    s.pollTimer = setTimeout(() => void poll(), s.foreign ? t.pollInstalling : t.poll)
    if (s.pollTimer.unref) s.pollTimer.unref()
  }

  // ---------- the worker ----------

  function ensureWorker() {
    if (s.closed || s.removing || !s.voices.en || s.conn || s.connecting || s.retryTimer || !player.name) return
    if (s.child) return // ours is starting: its 'listening' line connects
    connect()
  }

  function connect() {
    s.connecting = true
    if (s.worker !== 'up') s.worker = 'starting'
    changed()
    const sock = net.createConnection(L.socket)
    let buf = ''
    let opened = false
    sock.setEncoding('utf8')
    sock.on('connect', () => {
      opened = true
      s.conn = sock
      s.connecting = false
      sock.write(JSON.stringify({ op: 'hello', protocol: PROTOCOL }) + '\n')
    })
    sock.on('data', (d) => {
      buf += d
      if (buf.length > 4 * 1024 * 1024) return sock.destroy()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg && typeof msg === 'object') onMessage(msg)
      }
    })
    sock.on('error', (e) => {
      if (!opened) {
        s.connecting = false
        // Nobody serves the socket (no file, or a killed worker's file): start one, unless ours is on its way.
        if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') return spawnWorker()
        later(t.backoffMin, connect)
      }
    })
    sock.on('close', () => {
      if (!opened) return
      if (s.conn === sock) onDisconnect()
    })
  }

  function onMessage(msg) {
    if (msg.op === 'hello') {
      if (msg.protocol !== PROTOCOL) {
        if (typeof msg.protocol === 'number' && msg.protocol < PROTOCOL) return send({ op: 'quit' }) // an older plugin's
        s.workerError = 'another window runs a newer Speak: reload this window'
        return changed()
      }
      s.up = true
      s.worker = 'up'
      s.workerVoices = msg.voices || null
      s.workerError = null
      s.lockedTries = 0
      for (const p of s.pending.values()) sendSay(p.msg)
      for (const w of s.waiters) w()
      s.waiters.clear()
      changed()
      if (s.voices.ru && s.workerVoices && !s.workerVoices.ru) send({ op: 'quit' })
      return
    }
    if (msg.op === 'done' && typeof msg.id === 'string') {
      const p = s.pending.get(msg.id)
      if (!p) return
      s.pending.delete(msg.id)
      p.resolve(msg.reason ? { result: String(msg.result), reason: String(msg.reason) } : { result: String(msg.result) })
      return
    }
    if (msg.op === 'playing' && typeof msg.id === 'string') {
      try {
        if (onPlaying) onPlaying(msg.tabId ? { id: msg.id, tabId: msg.tabId, playing: !!msg.playing } : { id: msg.id, playing: !!msg.playing })
      } catch (e) {
        log.warn(`speak: playing listener: ${e && e.message}`)
      }
    }
  }

  function onDisconnect() {
    s.conn = null
    s.up = false
    s.workerVoices = null
    s.worker = s.voices.en && !s.closed ? 'starting' : 'down'
    const now = Date.now()
    for (const [id, p] of s.pending) {
      // Announcements go again to the next worker (the key keeps a repeat from being said twice there); a reply
      // or a sample does not: the person has moved on by the time a new worker has loaded.
      if (ANNOUNCE.has(p.msg.kind) && now - p.at < t.announcementMaxAge) continue
      s.pending.delete(id)
      p.resolve({ result: 'stopped', reason: 'the voice process stopped' })
    }
    changed()
    if (s.closed || s.removing) return
    if (s.child) return // ours: its exit decides (backoff or not)
    if (s.retryTimer) return // a backoff after an early death is already waiting: a close must not cut it short
    // Another window's worker went (its window closed, or a crash there): take over at once, a little apart from
    // the other windows doing the same (the lock settles who wins anyway).
    later(20 + Math.floor(Math.random() * 200), () => {
      s.voices.en = !!inst.installed(L, 'en', key, P) // a Remove elsewhere deletes the markers before the quit
      if (s.voices.en) ensureWorker()
      changed()
    })
  }

  function later(ms, fn) {
    clearTimeout(s.retryTimer)
    s.retryTimer = setTimeout(() => {
      s.retryTimer = null
      if (!s.closed) fn()
    }, ms)
  }

  function spawnWorker() {
    if (s.closed || s.removing || s.child) return
    // Read the markers again, never the last poll's answer: a Remove in another window deletes them before it
    // stops the worker, and a start from a stale "installed" would run a worker out of a folder being deleted.
    s.voices.en = !!inst.installed(L, 'en', key, P)
    if (!s.voices.en) {
      s.worker = 'down'
      return changed()
    }
    if (typeof processes !== 'object' || !processes || typeof processes.spawn !== 'function') {
      s.workerError = 'this app has no ctx.processes (update cc-cockpit)'
      s.worker = 'down'
      return changed()
    }
    let child
    try {
      inst.prepareRun(L)
      preparePlayer(player)
      const python = opts.python || L.envPython
      const argv = [python, '-I', '-B', path.join(workerDir, 'speak_worker.py'), '--run', L.run, '--socket', L.socket, '--models', L.models, '--player', JSON.stringify(player.argv || [])]
      if (s.voices.ru) argv.push('--ru')
      if (opts.workerArgs) argv.push(...opts.workerArgs)
      child = processes.spawn(argv, { cwd: L.rt })
    } catch (e) {
      return workerDied(`cannot start the voice process (${e && e.message ? e.message.slice(0, 120) : e})`, true)
    }
    s.child = child
    s.spawnedAt = Date.now()
    s.worker = 'starting'
    changed()
    let err = ''
    let out = ''
    child.onStderr((b) => {
      err = (err + Buffer.from(b).toString('utf8')).slice(-4096)
    })
    child.onData((b) => {
      out += Buffer.from(b).toString('utf8')
      if (out.includes('"listening"')) {
        out = ''
        if (!s.conn && !s.connecting) connect()
      }
      if (out.length > 4096) out = out.slice(-4096)
    })
    child.onExit((exit) => {
      if (s.child !== child) return
      s.child = null
      if (s.closed || s.removing) return
      if (!inst.installed(L, 'en', key, P)) {
        // Removed (here or in another window): a quit, not a failure.
        s.voices = { en: false, ru: false }
        s.worker = 'down'
        return changed()
      }
      if (exit.code === EXIT_LOCKED) {
        // Another window's worker holds the lock: connect to it (it may still be binding its socket).
        if (++s.lockedTries > t.lockedRetries) return workerDied('the voice process is held by another window and never answered', true)
        return later(t.lockedEvery, connect)
      }
      const upFor = Date.now() - s.spawnedAt
      const reason = lastLine(err) || (exit.signal ? `ended by ${exit.signal}` : `exit ${exit.code}`)
      if (upFor >= t.resetAfter) s.backoff = 0
      if (upFor < t.earlyDeath) return workerDied(`the voice process stopped: ${reason}`, true)
      // Up for a while, then gone (killed, or its models changed): start again at once.
      if (!s.conn) later(0, ensureWorker)
    })
  }

  function workerDied(reason, early) {
    s.workerError = reason
    s.worker = 'down'
    s.up = false
    if (early) s.backoff = s.backoff ? Math.min(s.backoff * 2, t.backoffMax) : t.backoffMin
    log.warn(`speak: ${reason}; next start in ${s.backoff} ms`)
    changed()
    later(s.backoff, () => {
      s.worker = 'starting'
      changed()
      connect()
    })
  }

  function send(msg) {
    if (!s.conn) return false
    try {
      s.conn.write(JSON.stringify(msg) + '\n')
      return true
    } catch {
      return false
    }
  }

  function sendSay(msg) {
    const { kind } = msg
    return send(kind === 'sample' ? { ...msg, op: 'sample' } : { ...msg, op: 'say' })
  }

  function disconnect() {
    clearTimeout(s.retryTimer)
    s.retryTimer = null
    const c = s.conn
    s.conn = null
    s.up = false
    if (c) c.destroy()
    s.worker = 'down'
  }

  // ---------- say, stop, sample ----------

  function waitUp() {
    if (s.up) return Promise.resolve(true)
    return new Promise((resolve) => {
      let done = false
      const fin = (v) => {
        if (done) return
        done = true
        clearTimeout(timer)
        s.waiters.delete(ok)
        resolve(v)
      }
      const ok = () => fin(true)
      const timer = setTimeout(() => fin(false), t.connectWait)
      s.waiters.add(ok)
      ensureWorker()
    })
  }

  async function say(req) {
    const msg = sayMessage(req)
    if (typeof msg === 'string') return { result: 'failed', reason: msg }
    const why = notReady(msg.lang)
    if (why) return { result: 'failed', reason: why }
    if (s.pending.has(msg.id)) return { result: 'failed', reason: 'that id is already in use' }
    if (!(await waitUp())) return { result: 'failed', reason: s.workerError || 'the voice process is not running' }
    return new Promise((resolve) => {
      s.pending.set(msg.id, { msg, resolve, at: Date.now() })
      if (!sendSay(msg)) {
        // Lost between the wait and the write: an announcement goes with the next worker, anything else fails.
        if (!ANNOUNCE.has(msg.kind)) {
          s.pending.delete(msg.id)
          resolve({ result: 'stopped', reason: 'the voice process stopped' })
        }
      }
    })
  }

  function notReady(lang) {
    if (!key) return plat.reason
    if (s.closed) return 'the runtime is closed'
    if (!s.voices.en) return 'the voices are not installed'
    if (lang === 'ru' && !s.voices.ru) return 'the Russian voices are not installed'
    if (!player.name) return player.hint
    return null
  }

  function stop(req = {}) {
    const msg = { op: 'stop' }
    if (req && typeof req.tabId === 'string') msg.tabId = req.tabId
    if (req && typeof req.kind === 'string') msg.kind = req.kind
    if (!msg.tabId && !msg.kind) {
      // Everything: announcements waiting for a new worker are dropped too.
      for (const [id, p] of s.pending) {
        if (!s.up) {
          s.pending.delete(id)
          p.resolve({ result: 'stopped' })
        }
      }
    }
    send(msg)
  }

  function sample(req = {}) {
    const voice = req.voice || pins.DEFAULT_VOICE[req.lang === 'ru' ? 'ru' : 'en']
    return say({ id: `sample-${crypto.randomUUID()}`, kind: 'sample', text: '', lang: req.lang, voice, speed: req.speed })
  }

  // ---------- install, cancel, remove ----------

  function install(req = {}) {
    if (!key) return Promise.resolve({ ok: false, error: plat.reason })
    if (s.job) return s.job.promise
    if (s.removing) return Promise.resolve({ ok: false, error: 'removing' })
    const id = crypto.randomUUID()
    const langs = []
    if (!inst.installed(L, 'en', key, P)) langs.push('en')
    if (req.russian && !inst.installed(L, 'ru', key, P)) langs.push('ru')
    if (!langs.length) return Promise.resolve({ ok: true })
    if (!inst.takeLock(L, id, langs[0])) {
      void poll()
      return Promise.resolve({ ok: false, error: 'an install is running in another window' })
    }
    const abort = new AbortController()
    const job = { id, lang: langs[0], abort, step: langs[0] === 'en' ? 'uv' : 'packages', done: undefined, total: undefined }
    s.job = job
    s.installError = null
    s.foreign = null
    changed()
    let lastPush = 0
    const push = (force) => {
      if (!store || (!force && Date.now() - lastPush < t.progressEvery)) return
      lastPush = Date.now()
      store.set(KEY_PROGRESS, { id, lang: job.lang, step: job.step, done: job.done ?? null, total: job.total ?? null, at: lastPush }).catch(() => {})
    }
    const cancelWatch = setInterval(async () => {
      if (!store) return
      try {
        if ((await store.get(KEY_CANCEL)) === id) abort.abort()
      } catch {}
    }, t.pollInstalling)
    if (cancelWatch.unref) cancelWatch.unref()
    job.promise = (async () => {
      let result = { ok: true }
      try {
        for (const lang of langs) {
          job.lang = lang
          await inst.install(lang, {
            L,
            key,
            processes,
            fetchFn: opts.fetchFn,
            pins: P,
            signal: abort.signal,
            workerDir,
            onStep: (p) => {
              job.step = p.step
              job.done = p.done
              job.total = p.total
              push(false)
              changed()
            },
          })
          s.voices = { en: !!inst.installed(L, 'en', key, P), ru: !!inst.installed(L, 'ru', key, P) }
        }
      } catch (e) {
        if (e instanceof inst.Cancelled) result = { ok: false, cancelled: true }
        else {
          const msg = e instanceof inst.InstallError ? e.message : `install failed (${e && e.message ? String(e.message).slice(0, 160) : e})`
          s.installError = job.lang === 'ru' && s.voices.en ? `Russian voices: ${msg}` : msg
          result = { ok: false, error: s.installError }
          log.warn(`speak: ${s.installError}`)
        }
      } finally {
        clearInterval(cancelWatch)
        inst.releaseLock(L, id)
        if (store) {
          await store.delete(KEY_PROGRESS).catch(() => {})
          await store.delete(KEY_CANCEL).catch(() => {})
        }
        s.job = null
      }
      await poll()
      return result
    })()
    return job.promise
  }

  async function cancel() {
    if (s.job) return s.job.abort.abort()
    if (!key || !store) return
    const holder = inst.lockHolder(L)
    if (holder) await store.set(KEY_CANCEL, holder.id).catch(() => {})
  }

  async function remove() {
    if (!key) return { ok: false, error: plat.reason }
    if (s.job) {
      s.job.abort.abort()
      await s.job.promise
    }
    if (inst.lockHolder(L)) return { ok: false, error: 'an install is running in another window' }
    s.removing = true
    changed()
    try {
      // The markers go first: every other window then sees "not installed" and starts no new worker.
      for (const lang of ['ru', 'en']) fs.rmSync(L.marker(lang), { force: true })
      s.voices = { en: false, ru: false }
      await quitWorker()
      if (s.child) s.child.kill()
      disconnect()
      await gone()
      await inst.removeAll(L)
      if (store) {
        await store.delete(KEY_PROGRESS).catch(() => {})
        await store.delete(KEY_CANCEL).catch(() => {})
      }
      s.installError = null
      s.workerError = null
      s.backoff = 0
      return { ok: true }
    } catch (e) {
      return { ok: false, error: `remove failed (${e && e.message ? String(e.message).slice(0, 160) : e})` }
    } finally {
      s.removing = false
      await poll()
    }
  }

  /** Asks the worker to go and waits for its socket to close (at most 2 s): end(), not destroy(), so the quit is sent. */
  function quitWorker() {
    const c = s.conn
    if (!c) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000)
      c.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        c.end(JSON.stringify({ op: 'quit' }) + '\n')
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  /** Until nobody answers on the socket (the worker has quit), at most 5 s. */
  async function gone() {
    const end = Date.now() + 5000
    while (Date.now() < end) {
      const up = await new Promise((resolve) => {
        const c = net.createConnection(L.socket)
        c.on('connect', () => {
          c.destroy()
          resolve(true)
        })
        c.on('error', () => resolve(false))
      })
      if (!up && !s.child) return
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  function close() {
    if (s.closed) return
    s.closed = true
    clearTimeout(s.pollTimer)
    clearTimeout(s.retryTimer)
    if (s.job) s.job.abort.abort()
    for (const p of s.pending.values()) p.resolve({ result: 'stopped', reason: 'the runtime is closed' })
    s.pending.clear()
    for (const w of s.waiters) w()
    if (s.conn) s.conn.destroy()
    s.conn = null
    if (s.child) s.child.kill()
  }

  void poll()
  return { state, install, cancel, remove, say, stop, sample, close }
}

/** The worker message for a say() request, or why it is refused. */
function sayMessage(req) {
  if (!req || typeof req !== 'object') return 'bad request'
  const { id, key, kind, tabId, stamp, text, lang, voice, speed } = req
  if (typeof id !== 'string' || !id || id.length > 100) return 'bad id'
  if (!['reply', 'inbox', 'calendar', 'sample'].includes(kind)) return 'bad kind'
  if (lang !== 'en' && lang !== 'ru') return 'bad lang'
  const voices = pins.VOICES[lang].map((v) => v.id)
  if (!voices.includes(voice)) return 'unknown voice'
  const sp = speed === undefined ? 1 : speed
  if (typeof sp !== 'number' || !(sp >= 0.5 && sp <= 2)) return 'bad speed'
  if (typeof text !== 'string' || (kind !== 'sample' && !text.trim())) return 'nothing to say'
  const msg = { id, kind, lang, voice, speed: sp, text: text.slice(0, 200000) }
  if (key !== undefined) {
    if (typeof key !== 'string' || !key || key.length > 300) return 'bad key'
    msg.key = key
  }
  if (tabId !== undefined) {
    if (typeof tabId !== 'string' || !tabId || tabId.length > 300) return 'bad tabId'
    msg.tabId = tabId
  }
  if (stamp !== undefined) {
    if (typeof stamp !== 'number' || !Number.isFinite(stamp)) return 'bad stamp'
    msg.stamp = stamp
  }
  return msg
}

function lastLine(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return (lines[lines.length - 1] || '').slice(0, 200)
}

module.exports = { createRuntime, sayMessage, PROTOCOL, EXIT_LOCKED, T }
