'use strict'
// The install's edges: the socket path budget and folder checks, a stalled, short-written or planted download, the
// lock taken over by two windows at once, and part files a killed install left.

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const http = require('node:http')
const path = require('node:path')
const { tmp, cleanup, onCleanup } = require('./helpers')
const inst = require('../lib/install')
const pins = require('../lib/pins')

test.afterEach(cleanup)

const KEY = pins.platformOf(pins.hostFacts()).key
const skip = !KEY || KEY.startsWith('win32') ? 'macOS or Linux only' : false
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

/** A data folder whose runtime/run/s.sock is exactly n bytes long. */
function dataDirWithSocketOf(n) {
  const base = tmp()
  const tail = '/runtime/run/s.sock'
  const pad = n - Buffer.byteLength(base) - 1 - tail.length
  assert.ok(pad > 0, 'the temp dir is short enough')
  const dir = path.join(base, 'd'.repeat(pad))
  fs.mkdirSync(dir)
  assert.equal(Buffer.byteLength(path.join(dir, 'runtime', 'run', 's.sock')), n)
  return dir
}

test('the socket stays in the data folder up to 103 bytes (this Mac\'s real one is 101), moves past it', { skip }, () => {
  for (const n of [101, 103]) {
    const L = inst.layout(dataDirWithSocketOf(n), KEY, { env: {} })
    assert.equal(L.socketDir, null, `${n} bytes stays`)
    assert.equal(L.socket, path.join(L.run, 's.sock'))
  }
  const L = inst.layout(dataDirWithSocketOf(104), KEY, { env: {}, tmpdir: tmp() })
  assert.ok(L.socketDir, 'moved to a short private folder')
  assert.ok(Buffer.byteLength(L.socket) <= inst.SOCKET_MAX)
})

test('the moved socket folder prefers XDG_RUNTIME_DIR', { skip }, () => {
  const xdg = tmp()
  const L = inst.layout(dataDirWithSocketOf(110), KEY, { env: { XDG_RUNTIME_DIR: xdg } })
  assert.equal(path.dirname(L.socketDir), xdg)
  const t = tmp()
  const rel = inst.layout(dataDirWithSocketOf(110), KEY, { env: { XDG_RUNTIME_DIR: 'relative/dir' }, tmpdir: t })
  assert.equal(path.dirname(rel.socketDir), t)
  const gone = inst.layout(dataDirWithSocketOf(110), KEY, { env: { XDG_RUNTIME_DIR: path.join(xdg, 'missing') }, tmpdir: t })
  assert.equal(path.dirname(gone.socketDir), t, 'set but missing: not used')
})

test('the socket folder is checked before use: a link or an open folder of ours', { skip }, () => {
  const L = inst.layout(dataDirWithSocketOf(110), KEY, { env: {}, tmpdir: tmp() })
  assert.equal(inst.socketDirProblem(L), null, 'not made yet: fine, the start makes it')
  const elsewhere = tmp()
  fs.symlinkSync(elsewhere, L.socketDir)
  assert.match(inst.socketDirProblem(L), /not this user's own/)
  fs.unlinkSync(L.socketDir)
  fs.mkdirSync(L.socketDir, { mode: 0o755 })
  fs.chmodSync(L.socketDir, 0o755)
  assert.equal(inst.socketDirProblem(L), null)
  assert.equal(fs.statSync(L.socketDir).mode & 0o777, 0o700, 'closed')
})

/** A local server: name -> { body, stallAfter? (bytes sent before it stops sending) }. */
async function server(files) {
  const srv = http.createServer((req, res) => {
    const f = files[decodeURIComponent(req.url.slice(1))]
    if (!f) return res.writeHead(404).end()
    res.writeHead(200, { 'content-length': f.body.length })
    if (f.stallAfter === undefined) return res.end(f.body)
    res.write(f.body.subarray(0, f.stallAfter)) // then nothing, ever
  })
  srv.on('connection', (s) => onCleanup(() => s.destroy()))
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  onCleanup(() => new Promise((r) => srv.close(r)))
  return `http://127.0.0.1:${srv.address().port}/`
}

const pinOf = (base, name, body) => ({ url: base + name, sha256: sha(body), size: body.length })

test('a download that stops sending fails as stalled, and leaves no part file', { timeout: 10000 }, async () => {
  const body = crypto.randomBytes(64 * 1024)
  const base = await server({ m: { body, stallAfter: 1000 } })
  const dest = path.join(tmp(), 'm')
  const t0 = Date.now()
  await assert.rejects(inst.download(pinOf(base, 'm', body), dest, { fetchFn: fetch, idleMs: 300 }), (e) => e instanceof inst.InstallError && /m: download stalled/.test(e.message))
  assert.ok(Date.now() - t0 < 3000)
  assert.ok(!fs.existsSync(dest) && !fs.existsSync(dest + '.part'))
})

test('a short write fails the download instead of passing the hash', { timeout: 10000 }, async (t) => {
  const body = crypto.randomBytes(32 * 1024)
  const base = await server({ m: { body } })
  const dest = path.join(tmp(), 'm')
  const probe = await fsp.open(path.join(tmp(), 'x'), 'w')
  const proto = Object.getPrototypeOf(probe)
  await probe.close()
  // A full disk: the first write takes nothing.
  t.mock.method(proto, 'write', async function (buf) {
    return { bytesWritten: 0, buffer: buf }
  })
  await assert.rejects(inst.download(pinOf(base, 'm', body), dest, { fetchFn: fetch }), /cannot write the download/)
  t.mock.restoreAll()
  assert.ok(!fs.existsSync(dest))
})

test('a link planted at the part file is never written through', { timeout: 10000 }, async () => {
  const body = crypto.randomBytes(16 * 1024)
  const base = await server({ m: { body } })
  const dir = tmp()
  const victim = path.join(tmp(), 'victim')
  fs.writeFileSync(victim, 'keep me')
  const dest = path.join(dir, 'm')
  fs.symlinkSync(victim, dest + '.part')
  await inst.download(pinOf(base, 'm', body), dest, { fetchFn: fetch })
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me')
  assert.equal(sha(fs.readFileSync(dest)), sha(body))
  assert.ok(!fs.lstatSync(dest).isSymbolicLink())
})

test('a stale lock taken over by two windows at once: only one holds it', { skip }, () => {
  const L = inst.layout(tmp(), KEY)
  fs.mkdirSync(L.rt, { recursive: true })
  const stale = () => fs.writeFileSync(L.lock, JSON.stringify({ pid: 999999, id: 'gone', lang: 'en', at: Date.now() }))
  stale()
  // Window B reads the stale lock; before it moves it, window A takes it over.
  let a = null
  const b = inst.takeLock(L, 'B', 'en', Date.now(), { afterRead: () => (a = inst.takeLock(L, 'A', 'en')) })
  assert.equal(a, true)
  assert.equal(b, false)
  assert.equal(JSON.parse(fs.readFileSync(L.lock, 'utf8')).id, 'A')
  assert.deepEqual(fs.readdirSync(L.rt).filter((f) => f.startsWith('install.lock.')), [], 'nothing left aside')
  // And alone, a stale lock is taken over.
  fs.unlinkSync(L.lock)
  stale()
  assert.equal(inst.takeLock(L, 'C', 'en'), true)
  assert.equal(JSON.parse(fs.readFileSync(L.lock, 'utf8')).id, 'C')
})
