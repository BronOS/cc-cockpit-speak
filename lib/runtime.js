'use strict'
// The voice runtime as the host sees it: all the host knows of Python, uv, the models and the player.
//
//   createRuntime(ctx, { onState, onPlaying, onRecent })
//     -> { state, install, cancel, remove, say, stop, sample, recent, repeat, close }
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
//   replies are not (the person has moved on), they resolve 'stopped'. Russian is live (state().liveVoices) only
//   while the connected worker said hello with it: a Russian say otherwise fails at once, never waits (the host reads
//   the text with the English voice meanwhile, as when Russian is not installed).
// - Install, cancel and remove work from any window: the install lock and the progress in ctx.appStorage tell the
//   other windows; markers on disk say what is installed, re-read every couple of seconds.
// - The Recent list (the last 20 things said, with their text) lives in the worker's memory only: this host keeps
//   the copy the worker last sent, never writes it anywhere, and it is gone when the worker stops. repeat(id) asks
//   the worker to play its own copy again, with the voice, language and speed it was said with.
// - speak.log in ctx.appDataDir: what happened to each item (the worker's lines, plus this host's restarts), never
//   the text.
// - Checks against the real app: a file test-mode.json in ctx.appDataDir holding { "recorder": true } (and nothing
//   naming a path or a program) makes the next worker write each piece as a wav under test-recordings/ and hold it
//   for its length instead of playing it. A worker in the wrong mode is asked to go when the file comes or goes.
//   Recordings are deleted when the worker stops and by Remove; the file itself is the tester's and stays.

const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const pins = require('./pins')
const inst = require('./install')
const { findPlayer, preparePlayer } = require('./player')

// 3: no streamed replies (protocol 2's say with stream, append and end went with translation, in 0.2.0). A hello of
// another version is handled below: an older worker is asked to go, a newer one is named in the state.
const PROTOCOL = 3
const EXIT_LOCKED = 75
const KEY_PROGRESS = 'runtime.install'
const KEY_CANCEL = 'runtime.cancel'
const KEY_STOPPED = 'stoppedAt' // host.js STOPPED_KEY: when the last Stop or Pause all was, in any window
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
const ANNOUNCE = new Set(['inbox', 'calendar', 'autopilot']) // ordered as announcements; re-sent to a new worker
const RECENT_MAX = 20
const MAX_LABEL = 200
const MAX_TEXT = 200000 // characters of a say's text (the worker takes up to 256 Ki)

function createRuntime(ctx, { onState, onPlaying, onRecent } = {}, opts = {}) {
  const t = { ...T, ...(opts.timings || {}) }
  const plat = pins.platformOf(opts.facts || pins.hostFacts())
  const key = plat.key
  const L = key ? inst.layout(ctx.appDataDir, key, { tmpdir: opts.tmpdir, env: opts.env }) : null
  const processes = ctx.processes
  const store = ctx.appStorage && typeof ctx.appStorage.get === 'function' ? ctx.appStorage : null
  const log = (ctx.log && typeof ctx.log.warn === 'function' ? ctx.log : null) || { info() {}, warn() {} }
  const player = key ? findPlayer({ platform: opts.platform || process.platform, PATH: process.env.PATH, systemRoot: process.env.SystemRoot, runDir: L.run, exists: opts.playerExists }) : { name: null }
  const workerDir = opts.workerDir || pins.WORKER_DIR
  const P = opts.pins || pins // tests: a fake download server's files
  const logPath = ctx.appDataDir ? path.join(ctx.appDataDir, 'speak.log') : null
  const testFile = ctx.appDataDir ? path.join(ctx.appDataDir, 'test-mode.json') : null
  const recordDir = ctx.appDataDir ? path.join(ctx.appDataDir, 'test-recordings') : null
  // The clock the backoff and the announcements' age are measured with (tests inject one); the timers themselves are
  // real, shortened through opts.timings.
  const clock = typeof opts.now === 'function' ? opts.now : Date.now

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
    childLive: false, // our child printed "listening" (it holds the lock)
    spawnedAt: 0,
    backoff: 0,
    retryTimer: null,
    pollTimer: null,
    lockedTries: 0,
    removing: false,
    pending: new Map(), // id -> { msg, resolve, at }
    quitOlder: null, // the pid of the older plugin's worker this host asked to go (-1 unknown); null since our hello
    waitingRepeats: new Set(), // repeat() calls waiting for the worker: { msg, stopped }, for stop() to reach
    waiters: new Set(), // say() calls waiting for the worker
    last: '',
    pid: null, // the worker's, from its hello
    queueLength: null,
    recent: [], // the worker's last list (memory only)
    hadWorker: false,
    playing: null, // { id, tabId?, piece, pieces, leftMs }: the item playing, for a host that starts mid-item
    testMode: false,
    workerRecording: null,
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
      workerPid: s.up ? s.pid : null,
      queueLength: s.up ? s.queueLength : null,
      playing: s.up && s.playing ? { ...s.playing } : null,
      testMode: s.testMode,
      // What the connected worker can say now. Russian is installed (voices.ru) a while before a worker with Silero
      // is up (the one without it is asked to go): only this says a Russian say would be played.
      liveVoices: { en: s.up && !!s.voices.en, ru: s.up && !!(s.workerVoices && s.workerVoices.ru) },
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
    s.testMode = readTestMode()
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
      // Removed (here or in another window): our worker (if we own it) goes too, and nothing starts until an install.
      if (s.child) s.child.kill()
      if (s.conn) disconnect()
      // Remove deletes everything, Recent too: a later install must not be seeded with the rows from before.
      if (s.recent.length) {
        s.recent = []
        emitRecent()
      }
    }
    if (s.voices.en) ensureWorker()
    // A worker started before Russian was installed has no Silero: ask it to go; the next one is started with it.
    if (s.up && s.voices.ru && s.workerVoices && !s.workerVoices.ru) send({ op: 'quit' })
    // The test switch came or went: the worker in the other mode goes; the next one starts in this one.
    if (s.up && s.workerRecording !== null && s.workerRecording !== s.testMode) send({ op: 'quit' })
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
    // Before every connect: the socket's folder must be ours and private, or another local user could serve a fake
    // worker there and receive every text. A missing folder is fine (the spawn makes it, checked the same way).
    const unsafe = inst.socketDirProblem(L)
    if (unsafe) {
      s.workerError = unsafe
      s.worker = 'down'
      return changed()
    }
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

  /**
   * The says that waited for this worker go to it, in order, once the shared stop stamp is read: a Stop or Pause all in
   * another window while they waited reaches them only through it (that window's stop went to a worker that never had
   * them), so one made before the stamp is answered stopped instead. A say made during the read waits for it too.
   */
  function flushPending() {
    if (![...s.pending.values()].some((p) => !p.repeat && !p.sent)) return
    const conn = s.conn
    s.flushing = true
    Promise.resolve()
      .then(() => (store ? store.get(KEY_STOPPED) : 0))
      .catch(() => 0) // unreadable: no stop known, as the host reads it
      .then((v) => {
        s.flushing = false
        if (s.conn !== conn || !s.up) return // gone meanwhile: the next hello sends them
        const stamp = typeof v === 'number' ? v : 0
        for (const [id, p] of [...s.pending]) {
          if (p.repeat || p.sent) continue
          if (p.wall <= stamp) {
            finish(id, { result: 'stopped', reason: 'stopped in another window' })
            continue
          }
          p.sent = sendSay(p.msg)
          if (p.sent) clearTimeout(p.timer)
        }
      })
  }

  function onMessage(msg) {
    if (msg.op === 'hello') {
      if (msg.protocol !== PROTOCOL) {
        if (typeof msg.protocol === 'number' && msg.protocol < PROTOCOL) {
          // An older plugin's worker: a window not reloaded since the update started it. It is asked to go once. If an
          // older one says hello again before any of ours did, that window's host won the socket again and started
          // another (a staggered reload): quitting that one too could go on for good, with nothing said anywhere. So
          // this host stops there and says why, still connected, so it hears that worker go (the old window reloaded
          // or closed) and takes over then. The same worker again (its pid) is asked again: the connection may have
          // dropped before the quit reached it, and only another worker shows the quit took effect. The budget comes
          // back with the next hello of a worker of ours.
          const pid = Number.isInteger(msg.pid) ? msg.pid : -1
          if (s.quitOlder === null || (pid !== -1 && pid === s.quitOlder)) {
            s.quitOlder = pid
            return send({ op: 'quit' })
          }
          s.workerError = 'an older Speak window is open: reload it'
          return changed()
        }
        s.workerError = 'another window runs a newer Speak: reload this window'
        return changed()
      }
      s.quitOlder = null
      s.up = true
      s.worker = 'up'
      s.workerVoices = msg.voices || null
      s.workerError = null
      s.lockedTries = 0
      s.hadWorker = true
      s.pid = Number.isInteger(msg.pid) ? msg.pid : null
      s.queueLength = Number.isInteger(msg.queue) ? msg.queue : 0
      s.workerRecording = typeof msg.recording === 'boolean' ? msg.recording : null
      s.playing = null
      // A new worker starts with an empty list: give it ours (the first seed wins there; a worker that already has
      // rows keeps its own and its list replaces ours).
      s.seeding = false
      const rows = s.recent.filter((r) => typeof r.voice === 'string' && typeof r.speed === 'number')
      if (rows.length) s.seeding = send({ op: 'seed', list: rows })
      flushPending()
      for (const w of s.waiters) w()
      s.waiters.clear()
      changed()
      if (s.voices.ru && s.workerVoices && !s.workerVoices.ru) send({ op: 'quit' })
      return
    }
    if (msg.op === 'done' && typeof msg.id === 'string') {
      if (!s.pending.has(msg.id)) return
      finish(msg.id, msg.reason ? { result: String(msg.result), reason: String(msg.reason) } : { result: String(msg.result) })
      return
    }
    if (msg.op === 'playing' && typeof msg.id === 'string') {
      const e = { id: msg.id, playing: !!msg.playing }
      if (typeof msg.tabId === 'string') e.tabId = msg.tabId
      // Progress for the card: piece n of m and an estimate of the time left (from the pace of the pieces so far).
      if (Number.isInteger(msg.piece) && Number.isInteger(msg.pieces)) {
        e.piece = msg.piece
        e.pieces = msg.pieces
        e.leftMs = Number.isFinite(msg.leftMs) ? Math.max(0, Math.round(msg.leftMs)) : 0
      }
      if (e.playing && e.piece) s.playing = { id: e.id, ...(e.tabId ? { tabId: e.tabId } : {}), piece: e.piece, pieces: e.pieces, leftMs: e.leftMs }
      else if (!e.playing && s.playing && s.playing.id === e.id) s.playing = null
      changed()
      try {
        if (onPlaying) onPlaying(e)
      } catch (err) {
        log.warn(`speak: playing listener: ${err && err.message}`)
      }
      return
    }
    if (msg.op === 'queue' && Number.isInteger(msg.length)) {
      s.queueLength = msg.length
      return changed()
    }
    if (msg.op === 'recent' && Array.isArray(msg.list)) {
      if (s.seeding) {
        s.seeding = false
        // The empty list a new worker sends with its hello, before our seed reached it: keep ours meanwhile.
        if (!msg.list.length) return
      }
      s.recent = msg.list.slice(0, RECENT_MAX).map(recentRow).filter(Boolean)
      return emitRecent()
    }
  }

  function emitRecent() {
    if (s.closed) return
    try {
      if (onRecent) onRecent(recent())
    } catch (e) {
      log.warn(`speak: recent listener: ${e && e.message}`)
    }
  }

  /** Newest first, at most 20: { id, kind, tabId?, label, text, lang, at, result? }. A copy each call. */
  function recent() {
    return s.recent.map(({ voice, speed, ...r }) => r)
  }

  function onDisconnect() {
    s.conn = null
    s.up = false
    s.workerVoices = null
    s.workerRecording = null
    s.playing = null
    s.pid = null
    s.queueLength = null
    // s.recent stays: this host's copy (memory only) seeds the next worker, so Recent outlives a worker restart (its
    // window closing, Install Russian, a crash).
    s.worker = s.voices.en && !s.closed ? 'starting' : 'down'
    const at = clock()
    for (const [id, p] of s.pending) {
      // Announcements go again to the next worker (the key keeps a repeat from being said twice there); a reply
      // or a sample does not: the person has moved on by the time a new worker has loaded.
      if (!p.sent) continue // never reached that worker: it waits for the next one (or its own timer)
      if (ANNOUNCE.has(p.msg.kind) && at - p.at < t.announcementMaxAge) {
        p.sent = false // sent again by the next worker's hello
        continue
      }
      finish(id, { result: 'stopped', reason: 'the voice process stopped' })
    }
    changed()
    if (s.closed || s.removing) return
    if (s.child) return // ours: its exit decides (backoff or not)
    if (s.retryTimer) return // a backoff after an early death is already waiting: a close must not cut it short
    // Another window's worker went (its window closed, or a crash there): take over at once, a little apart from
    // the other windows doing the same (the lock settles who wins anyway; the start gate holds it after an early death).
    later(20 + Math.floor(Math.random() * 200), () => {
      s.voices.en = !!inst.installed(L, 'en', key, P) // a Remove elsewhere deletes the markers before the quit
      if (s.voices.en) ensureWorker()
      changed()
    })
  }

  // ---------- the app-wide backoff ----------
  // Every window may start the worker, so a backoff kept by one host never held: the other window's host took over
  // a gone worker in 20-220 ms and a worker dying at start looped about once a second. run/starts.json keeps the last
  // successful starts (written by the host whose worker took the lock) for every window to read. A start is asked
  // for only when no worker answers, so a gone worker that started less than earlyDeath ago died early; the chain of
  // such starts gives the delay. A clean end (a quit, its window closing) breaks the chain: a takeover stays at once.
  const startsFile = () => path.join(L.run, 'starts.json') // L is null on a computer Speak does not support
  const STARTS_KEPT = 8

  function readStarts() {
    try {
      const v = JSON.parse(fs.readFileSync(startsFile(), 'utf8'))
      return Array.isArray(v) ? v.filter((e) => e && Number.isFinite(e.at)).slice(-STARTS_KEPT) : []
    } catch {
      return [] // none yet, or unreadable: no shared backoff (each host still has its own)
    }
  }

  function writeStarts(list) {
    try {
      const tmpFile = `${startsFile()}.${process.pid}.tmp`
      fs.writeFileSync(tmpFile, JSON.stringify(list.slice(-STARTS_KEPT)), { mode: 0o600 })
      fs.renameSync(tmpFile, startsFile())
    } catch {
      // the run folder went (a Remove): nothing to keep
    }
  }

  function recordStart(pid) {
    writeStarts([...readStarts(), { at: clock(), pid }])
  }

  /** A spawn that lost the lock (another worker holds it) was never the app's worker: out of the record. */
  function dropStart(pid) {
    const list = readStarts()
    if (list.some((e) => e.pid === pid)) writeStarts(list.filter((e) => e.pid !== pid))
  }

  function updateStart(pid, patch) {
    const list = readStarts()
    const i = list.findIndex((e) => e.pid === pid)
    if (i >= 0) writeStarts([...list.slice(0, i), { ...list[i], ...patch }, ...list.slice(i + 1)])
  }

  function recordCleanEnd(pid) {
    updateStart(pid, { clean: true })
  }

  /** The worker this host started went early (not a clean end): the first to notice sets when, for every window. */
  function markGone(pid) {
    const e = readStarts().find((x) => x.pid === pid)
    if (e && !e.clean && !Number.isFinite(e.goneAt)) updateStart(pid, { goneAt: clock() })
  }

  // Spawns this close together are one start (two windows asking at once); only one of them can take the lock.
  const SAME_START_MS = 500

  /**
   * How long a spawn must wait, from the app-wide record: 0 when the last start ended cleanly or lived past
   * earlyDeath. Otherwise its chain of early deaths gives the delay (backoffMin, doubled per death, capped), counted
   * from when it went: the same moment for every window, so no window starts sooner than the backoff. Starts are
   * recorded at spawn, so a worker that dies before it listens counts too.
   */
  function startGate() {
    const list = readStarts()
    if (!list.length) return 0
    const lastAt = list[list.length - 1].at
    const newest = list.filter((e) => lastAt - e.at < SAME_START_MS)
    if (newest.some((e) => e.clean)) return 0
    const now = clock()
    const gone = newest.map((e) => e.goneAt).filter(Number.isFinite)
    let goneAt = gone.length ? Math.max(...gone) : null
    if (goneAt === null) {
      if (now - lastAt >= t.earlyDeath) return 0 // it lived: start at once
      goneAt = now // nobody noticed before us (another window's worker, killed): now is when it went
      updateStart(list[list.length - 1].pid, { goneAt })
    }
    let k = 0
    let next = goneAt
    let counted = null
    for (const e of [...list].reverse()) {
      if (e.clean) break
      if (counted !== null && counted - e.at < SAME_START_MS) continue // the same start, from another window
      if (next - e.at >= t.earlyDeath) break
      k++
      next = e.at
      counted = e.at
    }
    if (!k) return 0
    return Math.max(0, goneAt + Math.min(t.backoffMin * 2 ** (k - 1), t.backoffMax) - now)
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
    // Every start, from any road (a refused connect to a dead worker's socket starts one at once), waits out the
    // app-wide backoff first.
    const wait = startGate()
    if (wait > 0) {
      if (!s.retryTimer) {
        log.warn(`speak: the voice process stopped soon after its start; next start in ${wait} ms`)
        later(wait, connect)
      }
      return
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
      if (logPath) argv.push('--log', logPath)
      s.testMode = readTestMode()
      if (s.testMode && recordDir) argv.push('--record', recordDir, ...(opts.testPlayer === true ? [] : ['--record-switch', testFile]))
      if (opts.workerArgs) argv.push(...opts.workerArgs)
      child = processes.spawn(argv, { cwd: L.rt })
    } catch (e) {
      return workerDied(`cannot start the voice process (${e && e.message ? e.message.slice(0, 120) : e})`, true)
    }
    s.child = child
    s.childLive = false
    recordStart(child.pid) // at the spawn: a worker that dies before it listens is a start too
    if (s.hadWorker) logEvent({ ev: 'restart', reason: s.workerError || 'the voice process went' })
    s.spawnedAt = clock()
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
        s.childLive = true // it took the lock: the app's worker, and the recordings (if any) are its
        if (!s.conn && !s.connecting) connect()
      }
      if (out.length > 4096) out = out.slice(-4096)
    })
    child.onExit((exit) => {
      if (s.child !== child) return
      s.child = null
      // Our worker's recordings (the text as audio) go with it, even when it was killed and could not clear them.
      // Only a worker that held the lock: one that lost it (LOCKED) must not delete the live worker's files.
      if (s.childLive) sweepWorkerFiles()
      if (exit.code === EXIT_LOCKED) dropStart(child.pid)
      else if (exit.code === 0 && !exit.signal) recordCleanEnd(child.pid)
      else if (!s.closed && !s.removing) markGone(child.pid)
      s.childLive = false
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
      if (exit.code === 0 && !exit.signal) {
        // Asked to go (a quit: the test switch flipped, Russian was installed, a newer plugin): not a failure, so no
        // backoff and no error; the next worker starts at once.
        if (!s.conn) later(0, ensureWorker)
        return
      }
      const upFor = clock() - s.spawnedAt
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
    s.pid = null
    s.queueLength = null
    if (s.recent.length) {
      s.recent = []
      emitRecent()
    }
    if (c) c.destroy()
    s.worker = 'down'
    // The close handler skips a connection that is no longer s.conn, so onDisconnect never runs for this one: every
    // say the worker got is answered here (the voices went, Remove), or it would wait for good. One not sent yet
    // keeps its own timer.
    for (const [id, p] of [...s.pending]) if (p.sent) finish(id, { result: 'stopped', reason: 'the voice process stopped' })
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
      const ok = (v = true) => fin(v)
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
    return new Promise((resolve) => {
      // In pending from the start, also while the worker starts: a Stop, Pause all or the tab's next prompt in that
      // wait must reach it (it resolves 'stopped' here, and never plays). The worker's hello sends what waits.
      const p = { msg, resolve, at: clock(), wall: Date.now(), sent: false, timer: null }
      s.pending.set(msg.id, p)
      if (s.up && !s.flushing) {
        p.sent = sendSay(msg)
        if (p.sent) return
      }
      p.timer = setTimeout(() => {
        if (s.pending.get(msg.id) === p && !p.sent) finish(msg.id, { result: 'failed', reason: s.workerError || 'the voice process is not running' })
      }, t.connectWait)
      if (p.timer.unref) p.timer.unref()
      ensureWorker()
    })
  }

  /** Ends a pending say: out of pending, its wait timer cleared, resolved once. */
  function finish(id, answer) {
    const p = s.pending.get(id)
    if (!p) return
    s.pending.delete(id)
    clearTimeout(p.timer)
    p.resolve(answer)
  }

  /** Whether a stop request covers a say message: the worker's own rule (worker/speak_worker.py Queue.stop). */
  function stopCovers(req, msg) {
    if (typeof req.id === 'string') return msg.id === req.id
    if (typeof req.kind === 'string') return msg.kind === req.kind && (typeof req.tabId !== 'string' || msg.tabId === req.tabId)
    if (typeof req.tabId === 'string') return msg.kind === 'reply' && msg.tabId === req.tabId
    return true
  }

  function notReady(lang) {
    if (!key) return plat.reason
    if (s.closed) return 'the runtime is closed'
    if (!s.voices.en) return 'the voices are not installed'
    if (lang === 'ru' && !s.voices.ru) return 'the Russian voices are not installed' // the others come with English
    // Installed, but the worker connected now has no Silero (started before the install, being replaced) or there is
    // none: a Russian say sent or held now would be lost with that worker, or wait for one that may not come (a held
    // say raced Stop, the tab's newer replies and a crash's requeue). It fails at once; the host reads Russian with
    // the English voice until liveVoices.ru.
    if (lang === 'ru' && !(s.up && s.workerVoices && s.workerVoices.ru)) return 'the Russian voices are not running yet'
    if (!player.name) return player.hint
    return null
  }

  /**
   * Plays a Recent row again (id from recent()): the worker's own copy of its text, voice, lang and speed. It replaces
   * what plays, is never deduped, and resolves like say() (under a new id of its own, so the row's id stays free).
   */
  async function repeat(id) {
    const row = typeof id === 'string' ? s.recent.find((r) => r.id === id) : null
    if (!row) return { result: 'failed', reason: 'not in the recent list' }
    const why = notReady(row.lang === 'ru' ? 'en' : row.lang) // a Russian row is checked when the worker is up
    if (why) return { result: 'failed', reason: why }
    // Waiting for the worker (it restarts), the click is not in pending yet: a Stop meanwhile must reach it all the
    // same, or it played after Stop all. stop() marks it, by the worker's own rule for the row it plays.
    const wait = { msg: { id: row.id, kind: row.kind, tabId: row.tabId }, stopped: false }
    s.waitingRepeats.add(wait)
    const up = await waitUp()
    s.waitingRepeats.delete(wait)
    if (wait.stopped) return { result: 'stopped' }
    if (!up) return { result: 'failed', reason: s.workerError || 'the voice process is not running' }
    const late = notReady(row.lang)
    if (late) return { result: 'failed', reason: late }
    const rid = `repeat-${crypto.randomUUID()}`
    return new Promise((resolve) => {
      // kind 'sample' here: a repeat is a click, never re-sent to a new worker (whose list no longer has the row).
      s.pending.set(rid, { msg: { kind: 'sample' }, repeat: true, sent: true, resolve, at: clock(), timer: null })
      if (!send({ op: 'repeat', id: rid, of: row.id })) {
        s.pending.delete(rid)
        resolve({ result: 'stopped', reason: 'the voice process stopped' })
      }
    })
  }

  /**
   * stop({}) everything; stop({ tabId }) that tab's reply (its turn started or it closed: an autopilot announcement
   * about the tab it just opened is not cut off); stop({ kind }), with a tabId or not, that kind; stop({ id }) one item.
   */
  function stop(req = {}) {
    req = req && typeof req === 'object' ? req : {}
    const msg = { op: 'stop' }
    for (const k of ['tabId', 'kind', 'id']) if (typeof req[k] === 'string') msg[k] = req[k]
    // What the worker has not got (waiting for it to start, or an announcement held for the next one) stops here.
    for (const [id, p] of [...s.pending]) if (!p.sent && !p.repeat && stopCovers(msg, p.msg)) finish(id, { result: 'stopped' })
    for (const w of s.waitingRepeats) if (stopCovers(msg, w.msg)) w.stopped = true
    send(msg)
  }

  function sample(req = {}) {
    const voice = req.voice || pins.DEFAULT_VOICE[pins.LANGS.includes(req.lang) ? req.lang : 'en']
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
      // Nothing of Speak's is left: the event log goes too (it names items, never their text, but it is ours), and
      // the recordings (the text as audio). test-mode.json stays: it is the tester's.
      if (logPath) for (const f of [logPath, logPath + '.1']) fs.rmSync(f, { force: true })
      if (recordDir) fs.rmSync(recordDir, { recursive: true, force: true })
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
    for (const id of [...s.pending.keys()]) finish(id, { result: 'stopped', reason: 'the runtime is closed' })
    for (const w of [...s.waiters]) w(false) // closed: nobody is coming up
    if (s.conn) s.conn.destroy()
    s.conn = null
    s.recent = []
    if (s.child) {
      // A window closing ends its worker on purpose: the next window takes over at once, never after a backoff.
      recordCleanEnd(s.child.pid) // a spawn still starting too: its lock, if it gets one, ends with this window
      s.child.kill()
      // Ours held the lock, so its files are its own: they go with it. Never for a child that lost it.
      if (s.childLive) sweepWorkerFiles()
    }
  }

  /**
   * What a killed worker leaves: its recordings (test mode) and the current and next piece in run/tmp (reply audio).
   * Only for our own child that held the lock: the next worker would clear them too, but not before it starts.
   */
  function sweepWorkerFiles() {
    if (recordDir) rmQuiet(recordDir)
    try {
      const tmpDir = path.join(L.run, 'tmp')
      for (const f of fs.readdirSync(tmpDir)) rmQuiet(path.join(tmpDir, f))
    } catch {}
  }

  function rmQuiet(p) {
    try {
      fs.rmSync(p, { recursive: true, force: true })
    } catch {}
  }

  /** test-mode.json says { "recorder": true }: a small regular file (never a link), anything else is off. */
  function readTestMode() {
    if (opts.testPlayer === true) return true
    if (!testFile) return false
    try {
      const st = fs.lstatSync(testFile)
      if (!st.isFile() || st.size > 4096) return false
      const v = JSON.parse(fs.readFileSync(testFile, 'utf8'))
      return !!v && typeof v === 'object' && v.recorder === true
    } catch {
      return false
    }
  }

  /** One line of this host's own in speak.log (the worker writes the rest, and rotates the file). */
  function logEvent(entry) {
    if (!logPath) return
    try {
      fs.appendFileSync(logPath, JSON.stringify({ t: Date.now(), ...entry }) + '\n', { mode: 0o600 })
    } catch {}
  }

  void poll()
  return { state, install, cancel, remove, say, stop, sample, recent, repeat, close }
}

/** One row of the worker's list, checked (it is the worker's data, but this host hands it to pages). */
function recentRow(r) {
  if (!r || typeof r !== 'object') return null
  if (typeof r.id !== 'string' || !r.id || r.id.length > 100) return null
  if (!['reply', 'inbox', 'calendar', 'autopilot'].includes(r.kind)) return null
  if (typeof r.text !== 'string' || !pins.LANGS.includes(r.lang)) return null
  const row = { id: r.id, kind: r.kind, label: typeof r.label === 'string' ? cut(r.label, MAX_LABEL) : '', text: r.text, lang: r.lang, at: Number.isFinite(r.at) ? r.at : 0 }
  if (typeof r.tabId === 'string') row.tabId = r.tabId
  if (typeof r.result === 'string') row.result = r.result
  // Kept for seeding the next worker (Repeat plays a row with its own voice and speed); not shown by recent().
  if (typeof r.voice === 'string') row.voice = r.voice
  if (typeof r.speed === 'number') row.speed = r.speed
  return row
}

/** The worker message for a say() request, or why it is refused. */
function sayMessage(req) {
  if (!req || typeof req !== 'object') return 'bad request'
  const { id, key, kind, tabId, stamp, text, lang, voice, speed, label } = req
  if (typeof id !== 'string' || !id || id.length > 100) return 'bad id'
  if (!['reply', 'inbox', 'calendar', 'autopilot', 'sample'].includes(kind)) return 'bad kind'
  if (!pins.LANGS.includes(lang)) return 'bad lang'
  const voices = pins.VOICES[lang].map((v) => v.id) // a voice of another language is refused: it would mispronounce
  if (!voices.includes(voice)) return 'unknown voice'
  const sp = speed === undefined ? 1 : speed
  if (typeof sp !== 'number' || !(sp >= 0.5 && sp <= 2)) return 'bad speed'
  if (typeof text !== 'string' || (kind !== 'sample' && !text.trim())) return 'nothing to say'
  const msg = { id, kind, lang, voice, speed: sp, text: cut(text, MAX_TEXT) }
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
  if (label !== undefined) {
    // What the Recent row shows; cut, never refused (a long tab title is not a reason to stay silent).
    if (typeof label !== 'string') return 'bad label'
    msg.label = cut(label, MAX_LABEL)
  }
  return msg
}

/**
 * At most n UTF-16 units, never ending in half a surrogate pair: an emoji cut in half becomes a lone surrogate, which
 * the worker cannot write back out as UTF-8 (one in a label once stopped every later broadcast).
 */
function cut(s, n) {
  if (s.length <= n) return s
  const code = s.charCodeAt(n - 1)
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n)
}

function lastLine(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return (lines[lines.length - 1] || '').slice(0, 200)
}

module.exports = { createRuntime, sayMessage, cut, PROTOCOL, EXIT_LOCKED, T }
