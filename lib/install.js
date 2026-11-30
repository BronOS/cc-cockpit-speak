'use strict'
// The voice runtime's install: a pinned uv, a private Python, the hash-locked packages and the checked models, all in
// the plugin's own folder (ctx.appDataDir/runtime). Nothing goes into the system: uv runs with --no-config (no
// uv.toml of the person's), its cache, Python and env given by flag (ctx.processes takes no env, and HOME and XDG_*
// reach the child), --no-bin and --no-registry (no python3.12 on the PATH, no Windows registry entry).
//
// - Every download is pinned (lib/pins.js) and checked by size and SHA-256 while it streams to a .part file; a
//   mismatch deletes the part and stops the install with the file's name.
// - The steps: uv, Python, packages, models, check (the worker loads the voice and makes one sentence, no sound).
//   The marker <lang>.ok, written last, carries the pins id: a later plugin with other pins sees "not installed".
//   Russian is a second install on top of English (its own packages, model and marker).
// - One install at a time for the app: install.lock (O_EXCL) holds the installing host's pid and an id; a lock whose
//   pid is gone, or older than 3 hours, is taken over. Other windows learn the progress from ctx.appStorage
//   (runtime.js polls it) and may ask the installer to cancel there.
// - Errors are short and plain (they reach the settings page and `ccc speak status`); uv's last stderr line is
//   added, never a whole log.

const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const pins = require('./pins')

const SOCKET_MAX = 103 // bytes: sun_path is 104 on macOS with its NUL
const LOCK_STALE_MS = 3 * 60 * 60 * 1000
const STEP_TIMEOUT_MS = 30 * 60 * 1000 // a uv step (torch is 130 MB); a hung one is killed
const CHECK_TIMEOUT_MS = 3 * 60 * 1000
const STEPS = Object.freeze({ en: ['uv', 'python', 'packages', 'models', 'check'], ru: ['packages', 'models', 'check'] })

class InstallError extends Error {}
class Cancelled extends Error {
  constructor() {
    super('cancelled')
  }
}

/** Every path of the runtime, from ctx.appDataDir and the platform key. */
function layout(appDataDir, key, opts = {}) {
  const win = (key || '').startsWith('win32')
  const rt = path.join(appDataDir, 'runtime')
  const run = path.join(rt, 'run')
  const hash = crypto.createHash('sha256').update(appDataDir).digest('hex').slice(0, 12)
  let socket = path.join(run, 's.sock')
  let socketDir = null
  if (win) socket = `\\\\.\\pipe\\bronos-speak-${hash}`
  else if (Buffer.byteLength(socket) > SOCKET_MAX) {
    // A long data folder (a deep home, a test's temp dir): a private folder in the temp dir, named for this data
    // folder so every window finds the same one. Checked before each use (owner, 0700, a real folder).
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    socketDir = path.join(opts.tmpdir || os.tmpdir(), `bronos-speak-${uid}-${hash}`)
    socket = path.join(socketDir, 's.sock')
    if (Buffer.byteLength(socket) > SOCKET_MAX) {
      socketDir = path.join('/tmp', `bronos-speak-${uid}-${hash}`)
      socket = path.join(socketDir, 's.sock')
    }
  }
  return {
    appDataDir,
    rt,
    run,
    socket,
    socketDir,
    uv: path.join(rt, 'uv', win ? 'uv.exe' : 'uv'),
    pythonDir: path.join(rt, 'python'),
    env: path.join(rt, 'env'),
    envPython: win ? path.join(rt, 'env', 'Scripts', 'python.exe') : path.join(rt, 'env', 'bin', 'python'),
    cache: path.join(rt, 'cache'),
    models: path.join(rt, 'models'),
    dl: path.join(rt, 'dl'),
    lock: path.join(rt, 'install.lock'),
    marker: (lang) => path.join(rt, `${lang}.ok`),
  }
}

/** Makes the run folder and the socket folder private (0700), refusing one that is not ours. */
function prepareRun(L) {
  fs.mkdirSync(L.run, { recursive: true, mode: 0o700 })
  for (const dir of [L.run, L.socketDir].filter(Boolean)) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    const st = fs.lstatSync(dir)
    const uid = typeof process.getuid === 'function' ? process.getuid() : st.uid
    if (!st.isDirectory() || st.uid !== uid) throw new InstallError(`the socket folder ${dir} is not this user's own`)
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700)
  }
}

/** The marker of an install of lang that matches these pins, or null. */
function installed(L, lang, key, P = pins) {
  try {
    const m = JSON.parse(fs.readFileSync(L.marker(lang), 'utf8'))
    if (!m || m.pins !== P.pinsId(lang, key)) return null
    if (!fs.existsSync(L.envPython)) return null
    for (const f of P.MODELS[lang]) if (!fs.existsSync(path.join(L.models, f.name))) return null
    return m
  } catch {
    return null
  }
}

// ---------- the lock ----------

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

/** The lock's holder { pid, id, at, lang } when a live install holds it, else null (a stale lock is left for take). */
function lockHolder(L, now = Date.now()) {
  let h
  try {
    h = JSON.parse(fs.readFileSync(L.lock, 'utf8'))
  } catch {
    return null
  }
  if (!h || typeof h.pid !== 'number' || typeof h.at !== 'number') return null
  if (!alive(h.pid) || now - h.at > LOCK_STALE_MS) return null
  return h
}

/** Takes the install lock for `id`; returns false when a live install holds it. */
function takeLock(L, id, lang, now = Date.now()) {
  fs.mkdirSync(L.rt, { recursive: true })
  const body = JSON.stringify({ pid: process.pid, id, lang, at: now })
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(L.lock, body, { flag: 'wx', mode: 0o600 })
      return true
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (lockHolder(L, now)) return false
      try {
        fs.unlinkSync(L.lock) // stale: its install is gone
      } catch {}
    }
  }
  return false
}

function releaseLock(L, id) {
  try {
    const h = JSON.parse(fs.readFileSync(L.lock, 'utf8'))
    if (h && h.id === id) fs.unlinkSync(L.lock)
  } catch {}
}

// ---------- downloads ----------

/**
 * Streams `pin.url` to `dest`, checking size and SHA-256 on the way; `onBytes(n)` for progress. A mismatch or an
 * abort deletes the part file. Never leaves a file at dest that does not match.
 */
async function download(pin, dest, { fetchFn, signal, onBytes }) {
  const part = dest + '.part'
  const label = path.basename(dest)
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  let fh = null
  try {
    let res
    try {
      res = await fetchFn(pin.url, { signal, redirect: 'follow' })
    } catch (e) {
      if (signal && signal.aborted) throw new Cancelled()
      throw new InstallError(`${label}: download failed (${shortError(e)})`)
    }
    if (!res.ok || !res.body) throw new InstallError(`${label}: download failed (HTTP ${res.status})`)
    fh = await fsp.open(part, 'w', 0o644)
    const hash = crypto.createHash('sha256')
    let size = 0
    try {
      for await (const chunk of res.body) {
        const buf = Buffer.from(chunk)
        size += buf.length
        if (size > pin.size) throw new InstallError(`${label}: checksum mismatch (larger than pinned)`)
        hash.update(buf)
        await fh.write(buf)
        if (onBytes) onBytes(buf.length)
      }
    } catch (e) {
      if (e instanceof InstallError) throw e
      if (signal && signal.aborted) throw new Cancelled()
      throw new InstallError(`${label}: download failed (${shortError(e)})`)
    }
    await fh.close()
    fh = null
    if (size !== pin.size || hash.digest('hex') !== pin.sha256) throw new InstallError(`${label}: checksum mismatch`)
    await fsp.rename(part, dest)
  } catch (e) {
    if (fh) await fh.close().catch(() => {})
    await fsp.rm(part, { force: true }).catch(() => {})
    throw e
  }
}

/** A file already in place with the pinned SHA-256 (a re-run skips it). */
async function hasPinned(pin, dest) {
  try {
    const st = await fsp.stat(dest)
    if (st.size !== pin.size) return false
    const hash = crypto.createHash('sha256')
    for await (const chunk of fs.createReadStream(dest)) hash.update(chunk)
    return hash.digest('hex') === pin.sha256
  } catch {
    return false
  }
}

// ---------- archives (uv ships as .tar.gz and, for Windows, .zip; Node has neither reader) ----------

/** The bytes of `member` in a gzipped ustar archive, or null. Plain files only; pax and GNU headers are skipped. */
function fromTarGz(gz, member) {
  const tar = zlib.gunzipSync(gz)
  let off = 0
  let longName = null
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512)
    if (h.every((b) => b === 0)) break
    const field = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '')
    const size = parseInt(field(124, 136).trim() || '0', 8)
    const type = String.fromCharCode(h[156] || 48)
    const prefix = field(345, 500)
    let name = longName || (prefix ? prefix + '/' + field(0, 100) : field(0, 100))
    longName = null
    const body = off + 512
    if (type === 'L') longName = tar.subarray(body, body + size).toString('utf8').replace(/\0.*$/s, '')
    else if ((type === '0' || type === '\0') && name.replace(/^\.\//, '') === member) return Buffer.from(tar.subarray(body, body + size))
    off = body + Math.ceil(size / 512) * 512
  }
  return null
}

/** The bytes of `member` in a zip archive (stored or deflated), CRC-checked, or null. */
function fromZip(zip, member) {
  let eocd = -1
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null
  const count = zip.readUInt16LE(eocd + 10)
  let p = zip.readUInt32LE(eocd + 16)
  for (let n = 0; n < count && p + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) return null
    const method = zip.readUInt16LE(p + 10)
    const crc = zip.readUInt32LE(p + 16)
    const csize = zip.readUInt32LE(p + 20)
    const nameLen = zip.readUInt16LE(p + 28)
    const extraLen = zip.readUInt16LE(p + 30)
    const commentLen = zip.readUInt16LE(p + 32)
    const local = zip.readUInt32LE(p + 42)
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    if (name === member) {
      if (zip.readUInt32LE(local) !== 0x04034b50) return null
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
      const raw = zip.subarray(start, start + csize)
      let data = null
      try {
        data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : null
      } catch {
        return null // a damaged stream: the same as a wrong CRC
      }
      if (!data || zlib.crc32(data) !== crc) return null
      return data
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return null
}

// ---------- running uv and Python ----------

/**
 * Runs argv on ctx.processes to its end: { code, signal, tail } (the last stderr line). Killed on abort or after
 * timeoutMs. ctx.exec is not used: it stops at 10 minutes and gives no output until the end.
 */
function run(processes, argv, { cwd, signal, timeoutMs = STEP_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Cancelled())
    let child
    try {
      child = processes.spawn(argv, { cwd })
    } catch (e) {
      return reject(new InstallError(`cannot run ${path.basename(argv[0])} (${shortError(e)})`))
    }
    let err = Buffer.alloc(0)
    let out = Buffer.alloc(0)
    const keep = (buf, more) => {
      const b = Buffer.concat([buf, Buffer.from(more)])
      return b.length > 8192 ? b.subarray(b.length - 8192) : b
    }
    child.onStderr((b) => (err = keep(err, b)))
    child.onData((b) => (out = keep(out, b)))
    child.end()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    const onAbort = () => child.kill()
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.onExit((exit) => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (signal && signal.aborted) return reject(new Cancelled())
      resolve({ code: timedOut ? null : exit.code, signal: exit.signal, timedOut, tail: lastLine(err), stdout: out.toString('utf8') })
    })
  })
}

function lastLine(buf) {
  const lines = buf
    .toString('utf8')
    .split(/\r?\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim())
    .filter(Boolean)
  return (lines[lines.length - 1] || '').slice(0, 200)
}

function shortError(e) {
  const m = e && e.cause && e.cause.code ? e.cause.code : e && e.code ? e.code : e && e.message ? e.message : String(e)
  return String(m).slice(0, 120)
}

async function must(what, p) {
  const r = await p
  if (r.code === 0) return r
  if (r.timedOut) throw new InstallError(`${what}: took too long`)
  throw new InstallError(`${what} failed${r.tail ? ': ' + r.tail : r.signal ? ` (${r.signal})` : ` (exit ${r.code})`}`)
}

function uvArgv(L, ...args) {
  return [L.uv, ...args, '--no-config', '--cache-dir', L.cache, '--quiet']
}

/** The Python uv installed into pythonDir (cpython-3.12.16-<platform>/bin/python3.12, or python.exe). */
function findPython(L, key, P = pins) {
  let names = []
  try {
    names = fs.readdirSync(L.pythonDir)
  } catch {}
  const dir = names.find((n) => n.startsWith(`cpython-${P.PYTHON.version}-`))
  if (!dir) return null
  const p = key.startsWith('win32') ? path.join(L.pythonDir, dir, 'python.exe') : path.join(L.pythonDir, dir, 'bin', 'python3.12')
  return fs.existsSync(p) ? p : null
}

// ---------- the install ----------

/**
 * Installs `lang` ('en', or 'ru' on top of an installed 'en'). `o`: processes (ctx.processes), key (platform key),
 * L (layout), fetchFn, signal, onStep({ step, done?, total? }), pins (tests). Resolves the check's numbers; rejects an
 * InstallError (its message for the page) or Cancelled.
 */
async function install(lang, o) {
  const { L, key, processes, signal } = o
  const P = o.pins || pins
  const fetchFn = o.fetchFn || fetch
  const step = (s, extra = {}) => o.onStep && o.onStep({ step: s, ...extra })
  const cancelled = () => {
    if (signal && signal.aborted) throw new Cancelled()
  }
  await fsp.mkdir(L.rt, { recursive: true })
  try {
    if (lang === 'en') {
      step('uv')
      const uvPin = P.UV.targets[key]
      const stamp = L.uv + '.pin'
      const have = fs.existsSync(L.uv) && readText(stamp) === uvPin.sha256
      if (!have) {
        const archive = path.join(L.dl, path.basename(new URL(uvPin.url).pathname))
        let done = 0
        await download(uvPin, archive, { fetchFn, signal, onBytes: (n) => step('uv', { done: (done += n), total: uvPin.size }) })
        const bytes = fs.readFileSync(archive)
        const exe = uvPin.archive === 'zip' ? fromZip(bytes, uvPin.member) : fromTarGz(bytes, uvPin.member)
        fs.rmSync(archive, { force: true })
        if (!exe) throw new InstallError('uv: the archive has no uv in it')
        fs.mkdirSync(path.dirname(L.uv), { recursive: true })
        fs.writeFileSync(L.uv, exe, { mode: 0o755 })
        fs.writeFileSync(stamp, uvPin.sha256)
      }
      cancelled()
      step('python')
      if (!findPython(L, key, P)) {
        await must('Python', run(processes, uvArgv(L, 'python', 'install', P.PYTHON.version, '--install-dir', L.pythonDir, '--no-bin', '--no-registry'), { cwd: L.rt, signal }))
      }
      const py = findPython(L, key, P)
      if (!py) throw new InstallError(`Python ${P.PYTHON.version} is not where uv put it`)
      cancelled()
      step('packages')
      fs.rmSync(L.env, { recursive: true, force: true }) // a half-made or older env is never reused
      await must('the voice env', run(processes, uvArgv(L, 'venv', L.env, '--python', py, '--no-python-downloads'), { cwd: L.rt, signal }))
      await pipInstall(o, P.PACKAGES.en)
    } else {
      if (!installed(L, 'en', key, P)) throw new InstallError('install the English voice first')
      const req = P.PACKAGES.ru[key]
      if (!req) throw new InstallError(pins.NOT_SUPPORTED)
      step('packages')
      await pipInstall(o, req)
    }
    cancelled()
    const files = P.MODELS[lang]
    const total = files.reduce((n, f) => n + f.size, 0)
    let done = 0
    step('models', { done, total })
    for (const f of files) {
      const dest = path.join(L.models, f.name)
      if (await hasPinned(f, dest)) {
        done += f.size
        step('models', { done, total })
        continue
      }
      await download(f, dest, { fetchFn, signal, onBytes: (n) => step('models', { done: (done += n), total }) })
    }
    cancelled()
    step('check')
    prepareRun(L)
    const worker = path.join(o.workerDir || pins.WORKER_DIR, 'speak_worker.py')
    const r = await must(
      `the ${lang === 'ru' ? 'Russian' : 'English'} voice check`,
      run(processes, [L.envPython, '-I', '-B', worker, '--check', '--run', L.run, '--models', L.models, '--lang', lang], { cwd: L.rt, signal, timeoutMs: CHECK_TIMEOUT_MS }),
    )
    let check = null
    try {
      check = JSON.parse(r.stdout.trim().split('\n').pop())
    } catch {}
    fs.writeFileSync(L.marker(lang), JSON.stringify({ pins: P.pinsId(lang, key), at: Date.now(), check }))
    return check
  } finally {
    // The download cache is as big as the packages again; nothing needs it once they are in the env.
    await fsp.rm(L.cache, { recursive: true, force: true }).catch(() => {})
    await fsp.rm(L.dl, { recursive: true, force: true }).catch(() => {})
  }
}

async function pipInstall(o, req) {
  const { L, processes, signal } = o
  const file = path.join(o.workerDir || pins.WORKER_DIR, req.file)
  await must(
    'the voice packages',
    run(processes, uvArgv(L, 'pip', 'install', '--python', L.envPython, '--require-hashes', '--only-binary', ':all:', ...req.indexes, '-r', file), { cwd: L.rt, signal }),
  )
}

function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim()
  } catch {
    return null
  }
}

/** Deletes everything the runtime made (the store's own storage.json beside it stays). */
async function removeAll(L) {
  for (const lang of ['ru', 'en']) fs.rmSync(L.marker(lang), { force: true })
  await fsp.rm(L.rt, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  if (L.socketDir) await fsp.rm(L.socketDir, { recursive: true, force: true }).catch(() => {})
}

module.exports = {
  layout,
  prepareRun,
  installed,
  install,
  removeAll,
  lockHolder,
  takeLock,
  releaseLock,
  download,
  fromTarGz,
  fromZip,
  findPython,
  InstallError,
  Cancelled,
  STEPS,
  SOCKET_MAX,
}
