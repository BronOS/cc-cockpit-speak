'use strict'
// The install against a local download server and a fake uv (a Node script packed in a real .tar.gz): the steps and
// uv's flags, a checksum mismatch, cancel, remove, the lock across windows, a stale lock, the archive readers.

const test = require('node:test')
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const zlib = require('node:zlib')
const { tmp, cleanup, onCleanup, sharedStore, makeCtx, until, sleep } = require('./helpers')
const { createRuntime } = require('../lib/runtime')
const inst = require('../lib/install')
const pins = require('../lib/pins')

test.afterEach(cleanup)

const FACTS = pins.hostFacts()
const KEY = pins.platformOf(FACTS).key
const skip = !KEY || KEY.startsWith('win32') ? 'macOS or Linux only' : false
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

// The fake uv: records its argv beside itself and makes what the real one would (a Python, an env whose "python"
// answers the worker's --check). A file named "fail-<word>" beside it makes the command with that word fail.
const FAKE_UV = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const here = __dirname
const argv = process.argv.slice(2)
fs.appendFileSync(path.join(here, '..', '..', 'uv-calls.jsonl'), JSON.stringify(argv) + '\\n')
for (const w of argv) if (fs.existsSync(path.join(here, 'fail-' + w))) { process.stderr.write('error: fake failure in ' + w + '\\n'); process.exit(2) }
const fakePython = '#!/usr/bin/env node\\nconst a = process.argv.slice(2); if (a.includes("--check")) { console.log(JSON.stringify({ lang: a[a.indexOf("--lang") + 1], load: 0.1, total: 0.2 })) }\\n'
const val = (flag) => argv[argv.indexOf(flag) + 1]
if (argv[0] === 'python' && argv[1] === 'install') {
  const bin = path.join(val('--install-dir'), 'cpython-' + argv[2] + '-fake', 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'python3.12'), fakePython, { mode: 0o755 })
} else if (argv[0] === 'venv') {
  fs.mkdirSync(path.join(argv[1], 'bin'), { recursive: true })
  fs.writeFileSync(path.join(argv[1], 'bin', 'python'), fakePython, { mode: 0o755 })
} else if (argv[0] === 'pip') {
  fs.mkdirSync(val('--cache-dir'), { recursive: true })
  fs.writeFileSync(path.join(val('--cache-dir'), 'wheel'), 'x')
}
`

/** Files served by a local server: name -> Buffer. slow: names streamed slowly (cancel tests). */
async function server(files, { slow = new Set(), corrupt = new Set() } = {}) {
  const hits = []
  const srv = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1))
    hits.push(name)
    let body = files[name]
    if (!body) return res.writeHead(404).end()
    if (corrupt.has(name)) body = Buffer.concat([body.subarray(0, body.length - 1), Buffer.from([body[body.length - 1] ^ 1])])
    res.writeHead(200, { 'content-length': body.length })
    if (!slow.has(name)) return res.end(body)
    let off = 0
    const tick = setInterval(() => {
      if (off >= body.length) return clearInterval(tick), res.end()
      res.write(body.subarray(off, (off += 1024)))
    }, 20)
    res.on('close', () => clearInterval(tick))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  onCleanup(() => new Promise((r) => srv.close(r)))
  return { base: `http://127.0.0.1:${srv.address().port}/`, hits }
}

/** A fake pin set served by srv: the fake uv in a .tar.gz, three small "models", the real requirement file names. */
function fakePins(dir, base, { modelSize = 64 * 1024 } = {}) {
  const t = pins.UV.targets[KEY]
  const stage = path.join(dir, 'stage')
  fs.mkdirSync(path.join(stage, path.dirname(t.member)), { recursive: true })
  fs.writeFileSync(path.join(stage, t.member), FAKE_UV, { mode: 0o755 })
  const archive = path.join(dir, 'uv.tar.gz')
  cp.execFileSync('tar', ['-czf', archive, '-C', stage, path.dirname(t.member)])
  const files = { 'uv.tar.gz': fs.readFileSync(archive) }
  const model = (name, seed) => {
    files[name] = crypto.createHash('sha512').update(seed).digest().subarray(0, 64).toString('hex').repeat(Math.ceil(modelSize / 128)).slice(0, modelSize)
    files[name] = Buffer.from(files[name])
    return { name, url: base + name, sha256: sha(files[name]), size: files[name].length }
  }
  const P = {
    ...pins,
    UV: { version: 'fake', targets: { [KEY]: { ...t, url: base + 'uv.tar.gz', sha256: sha(files['uv.tar.gz']), size: files['uv.tar.gz'].length } } },
    MODELS: { en: [model('kokoro-v1.0.onnx', 'a'), model('voices-v1.0.bin', 'b')], ru: [model('v5_ru.pt', 'c')] },
  }
  P.pinsId = (lang) => `fake-${lang}`
  return { P, files }
}

async function setup(opts = {}) {
  const dir = tmp()
  const appDataDir = path.join(dir, 'app')
  fs.mkdirSync(appDataDir)
  const srvFiles = {}
  const srv = await server(srvFiles, opts)
  const { P, files } = fakePins(dir, srv.base, opts)
  Object.assign(srvFiles, files)
  const store = sharedStore()
  const make = () => {
    const ctx = makeCtx({ appDataDir, store })
    const states = []
    const rt = createRuntime(ctx, { onState: (s) => states.push(s) }, { facts: FACTS, pins: P, timings: { poll: 50, pollInstalling: 30, progressEvery: 0 }, playerExists: () => true })
    onCleanup(() => rt.close())
    return { rt, ctx, states }
  }
  const calls = () => fs.readFileSync(path.join(appDataDir, 'uv-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  return { dir, appDataDir, srv, P, make, store, calls, L: inst.layout(appDataDir, KEY) }
}

test('a clean install reaches ready: uv, a private Python, the env, the models, the check', { skip, timeout: 20000 }, async () => {
  const t = await setup()
  const { rt, states } = t.make()
  // The worker would start once ready; this test is about the install, so the voices' python is a fake that exits.
  const r = await rt.install({})
  assert.deepEqual(r, { ok: true })
  const s = rt.state()
  assert.equal(s.voices.en, true)
  assert.equal(s.voices.ru, false)
  assert.deepEqual([...new Set(states.filter((x) => x.installing).map((x) => x.installing.step))], ['uv', 'python', 'packages', 'models', 'check'])
  const models = states.filter((x) => x.installing && x.installing.step === 'models' && x.installing.total)
  assert.ok(models.length && models.at(-1).installing.done === models.at(-1).installing.total)

  const calls = t.calls()
  for (const c of calls) {
    assert.ok(c.includes('--no-config'), c.join(' '))
    assert.equal(c[c.indexOf('--cache-dir') + 1], t.L.cache) // never ~/.cache/uv
  }
  const py = calls.find((c) => c[0] === 'python')
  assert.deepEqual(py.slice(0, 3), ['python', 'install', pins.PYTHON.version])
  assert.ok(py.includes('--no-bin') && py.includes('--no-registry'))
  assert.equal(py[py.indexOf('--install-dir') + 1], t.L.pythonDir)
  const venv = calls.find((c) => c[0] === 'venv')
  assert.ok(venv.includes('--no-python-downloads'))
  assert.ok(venv[venv.indexOf('--python') + 1].startsWith(t.L.pythonDir))
  const pip = calls.find((c) => c[0] === 'pip')
  assert.ok(pip.includes('--require-hashes'))
  assert.equal(pip[pip.indexOf('--only-binary') + 1], ':all:')
  assert.equal(pip[pip.indexOf('-r') + 1], path.join(pins.WORKER_DIR, 'requirements-en.txt'))
  // Everything under the plugin's folder; the cache and the downloads gone once done.
  assert.equal(fs.existsSync(t.L.cache), false)
  assert.equal(fs.existsSync(t.L.dl), false)
  assert.equal(fs.existsSync(t.L.lock), false)
  for (const f of t.P.MODELS.en) assert.ok(fs.existsSync(path.join(t.L.models, f.name)))
})

test('Russian goes on top of English with its own packages and model', { skip, timeout: 20000 }, async () => {
  const t = await setup()
  const { rt } = t.make()
  assert.deepEqual(await rt.install({ russian: true }), { ok: true })
  assert.deepEqual(rt.state().voices, { en: true, ru: true })
  const pips = t.calls().filter((c) => c[0] === 'pip')
  assert.equal(pips.length, 2)
  assert.equal(path.basename(pips[1][pips[1].indexOf('-r') + 1]), pins.PACKAGES.ru[KEY].file)
  if (KEY === 'linux-x64') assert.ok(pips[1].includes('https://download.pytorch.org/whl/cpu'))
})

test('a checksum mismatch stops the install with the file name and deletes the partial file', { skip, timeout: 20000 }, async () => {
  const t = await setup({ corrupt: new Set(['voices-v1.0.bin']) })
  const { rt } = t.make()
  const r = await rt.install({})
  assert.equal(r.ok, false)
  assert.equal(r.error, 'voices-v1.0.bin: checksum mismatch')
  const s = rt.state()
  assert.equal(s.phase, 'error')
  assert.equal(s.error, 'voices-v1.0.bin: checksum mismatch')
  assert.equal(s.voices.en, false)
  assert.equal(fs.existsSync(path.join(t.L.models, 'voices-v1.0.bin.part')), false)
  assert.equal(fs.existsSync(path.join(t.L.models, 'voices-v1.0.bin')), false)
  assert.equal(fs.existsSync(t.L.marker('en')), false)
  assert.equal(fs.existsSync(t.L.lock), false)
})

test('a failing uv step names the step and uv\'s last line', { skip, timeout: 20000 }, async () => {
  const t = await setup()
  const { rt } = t.make()
  // Let the uv step put uv in place, then make "pip" fail.
  const watch = setInterval(() => {
    if (fs.existsSync(t.L.uv)) fs.writeFileSync(path.join(path.dirname(t.L.uv), 'fail-pip'), '')
  }, 1)
  const r = await rt.install({})
  clearInterval(watch)
  assert.equal(r.ok, false)
  assert.equal(r.error, 'the voice packages failed: error: fake failure in pip')
})

test('cancel stops a download, deletes the part, leaves no error and frees the lock', { skip, timeout: 20000 }, async () => {
  const t = await setup({ slow: new Set(['kokoro-v1.0.onnx']), modelSize: 512 * 1024 })
  const { rt } = t.make()
  const p = rt.install({})
  await until(() => rt.state().installing && rt.state().installing.step === 'models' && rt.state().installing.done > 0, 'downloading')
  await rt.cancel()
  assert.deepEqual(await p, { ok: false, cancelled: true })
  const s = rt.state()
  assert.equal(s.phase, 'missing')
  assert.equal(s.error, undefined)
  assert.equal(fs.existsSync(path.join(t.L.models, 'kokoro-v1.0.onnx.part')), false)
  assert.equal(fs.existsSync(t.L.lock), false)
})

test('another window sees the progress, cannot start a second install, and can cancel this one', { skip, timeout: 20000 }, async () => {
  const t = await setup({ slow: new Set(['kokoro-v1.0.onnx']), modelSize: 512 * 1024 })
  const a = t.make()
  const b = t.make()
  const p = a.rt.install({})
  await until(() => b.rt.state().phase === 'installing' && b.rt.state().installing.step === 'models', 'b sees the install')
  assert.deepEqual(await b.rt.install({}), { ok: false, error: 'an install is running in another window' })
  await b.rt.cancel()
  assert.deepEqual(await p, { ok: false, cancelled: true })
  await until(() => b.rt.state().phase === 'missing', 'b sees it end')
})

test('a stale lock (its pid gone) is taken over', { skip, timeout: 20000 }, async () => {
  const t = await setup()
  fs.mkdirSync(t.L.rt, { recursive: true })
  const dead = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout
  fs.writeFileSync(t.L.lock, JSON.stringify({ pid: Number(dead), id: 'old', lang: 'en', at: Date.now() }))
  const { rt } = t.make()
  assert.deepEqual(await rt.install({}), { ok: true })
})

test('remove leaves nothing the runtime made (the store\'s own storage.json stays)', { skip, timeout: 20000 }, async () => {
  const t = await setup()
  const { rt } = t.make()
  fs.writeFileSync(path.join(t.appDataDir, 'storage.json'), '{}')
  assert.deepEqual(await rt.install({ russian: true }), { ok: true })
  fs.rmSync(path.join(t.appDataDir, 'uv-calls.jsonl')) // the fake uv's own log
  assert.deepEqual(await rt.remove(), { ok: true })
  assert.deepEqual(fs.readdirSync(t.appDataDir), ['storage.json'])
  assert.equal(rt.state().phase, 'missing')
  assert.deepEqual(rt.state().voices, { en: false, ru: false })
})

test('the archive readers take the real formats: ustar from tar, zip stored and deflated', { timeout: 10000 }, () => {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'pkg'))
  fs.writeFileSync(path.join(dir, 'pkg', 'uv'), 'the uv bytes')
  fs.writeFileSync(path.join(dir, 'pkg', 'uvx'), 'other')
  cp.execFileSync('tar', ['-czf', path.join(dir, 'a.tar.gz'), '-C', dir, 'pkg'])
  const gz = fs.readFileSync(path.join(dir, 'a.tar.gz'))
  assert.equal(inst.fromTarGz(gz, 'pkg/uv').toString(), 'the uv bytes')
  assert.equal(inst.fromTarGz(gz, 'pkg/none'), null)
  const zip = makeZip([
    ['uvx.exe', Buffer.from('x'.repeat(100)), 8],
    ['uv.exe', Buffer.from('the exe '.repeat(50)), 8],
    ['uvw.exe', Buffer.from('stored'), 0],
  ])
  assert.equal(inst.fromZip(zip, 'uv.exe').toString(), 'the exe '.repeat(50))
  assert.equal(inst.fromZip(zip, 'uvw.exe').toString(), 'stored')
  assert.equal(inst.fromZip(zip, 'nope.exe'), null)
  const bad = Buffer.from(zip)
  bad[40] ^= 0xff // inside the first entry's data: its CRC no longer matches
  assert.equal(inst.fromZip(bad, 'uvx.exe'), null)
})

test('a socket path too long for the data folder goes to a private folder in the temp dir', () => {
  const deep = path.join('/Users', 'x'.repeat(80), 'plugin-data', '_app', 'bronos.speak')
  const L = inst.layout(deep, 'darwin-arm64', { tmpdir: '/tmp' })
  assert.ok(Buffer.byteLength(L.socket) <= inst.SOCKET_MAX, L.socket)
  assert.match(path.basename(L.socketDir), /^bronos-speak-\d+-[0-9a-f]{12}$/)
  assert.equal(inst.layout(deep, 'darwin-arm64', { tmpdir: '/tmp' }).socket, L.socket) // every window finds the same one
  const short = inst.layout('/home/u/.config/cc-cockpit/plugin-data/_app/bronos.speak', 'linux-x64')
  assert.equal(short.socketDir, null)
  assert.match(inst.layout('C:\\x', 'win32-x64').socket, /^\\\\\.\\pipe\\bronos-speak-[0-9a-f]{12}$/)
})

/** A minimal zip writer for the reader's test (method 0 stored, 8 deflated). */
function makeZip(entries) {
  const locals = []
  const centrals = []
  let off = 0
  for (const [name, data, method] of entries) {
    const body = method === 8 ? zlib.deflateRawSync(data) : data
    const n = Buffer.from(name)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(zlib.crc32(data), 14)
    lh.writeUInt32LE(body.length, 18)
    lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(n.length, 26)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(method, 10)
    ch.writeUInt32LE(zlib.crc32(data), 16)
    ch.writeUInt32LE(body.length, 20)
    ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(n.length, 28)
    ch.writeUInt32LE(off, 42)
    locals.push(lh, n, body)
    centrals.push(ch, n)
    off += 30 + n.length + body.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(off, 16)
  return Buffer.concat([...locals, cd, eocd])
}
