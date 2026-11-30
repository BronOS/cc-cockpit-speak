'use strict'
// The runtime against the real worker (worker/speak_worker.py with --fake-voice: silence, no player, no sound):
// two windows share one worker, the order rules seen from the host, restarts with a growing delay, the refusals.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmp, cleanup, sharedStore, makeCtx, until, sleep, PYTHON } = require('./helpers')
const { createRuntime, sayMessage } = require('../lib/runtime')
const inst = require('../lib/install')
const pins = require('../lib/pins')

test.afterEach(cleanup)

const FACTS = pins.hostFacts()
const KEY = pins.platformOf(FACTS).key
const skip = !PYTHON || !KEY || KEY.startsWith('win32') ? 'needs python3.10+ and macOS or Linux' : false
const T = { backoffMin: 100, backoffMax: 800, earlyDeath: 60000, poll: 100, pollInstalling: 50, connectWait: 5000, lockedEvery: 30 }

/** The markers and files an English install leaves, so the runtime starts a worker. */
function fakeInstalled(appDataDir, russian = false) {
  const L = inst.layout(appDataDir, KEY)
  fs.mkdirSync(path.dirname(L.envPython), { recursive: true })
  fs.writeFileSync(L.envPython, '')
  fs.mkdirSync(L.models, { recursive: true })
  for (const lang of russian ? ['en', 'ru'] : ['en']) {
    for (const f of pins.MODELS[lang]) fs.writeFileSync(path.join(L.models, f.name), '')
    fs.writeFileSync(L.marker(lang), JSON.stringify({ pins: pins.pinsId(lang, KEY) }))
  }
  return L
}

function windows(n, { russian = false, workerArgs = [], timings = {} } = {}) {
  const appDataDir = tmp()
  const L = fakeInstalled(appDataDir, russian)
  const store = sharedStore()
  const played = path.join(appDataDir, 'played.jsonl')
  const out = []
  for (let i = 0; i < n; i++) {
    const ctx = makeCtx({ appDataDir, store })
    const events = { states: [], playing: [] }
    const rt = createRuntime(ctx, { onState: (s) => events.states.push(s), onPlaying: (p) => events.playing.push(p) }, {
      facts: FACTS,
      python: PYTHON,
      workerArgs: ['--fake-voice', '0.01', '--fake-log', played, ...workerArgs],
      timings: { ...T, ...timings },
      playerExists: () => true,
    })
    out.push({ rt, ctx, events })
  }
  const readPlayed = () => (fs.existsSync(played) ? fs.readFileSync(played, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  return { w: out, L, store, readPlayed, close: () => out.forEach((x) => x.rt.close()) }
}

const reply = (id, text, tabId = 't1', extra = {}) => ({ id, kind: 'reply', tabId, text, lang: 'en', voice: 'af_heart', speed: 1, ...extra })
const long = (n) => Array.from({ length: n }, (_, i) => `Sentence ${i} is here.`).join(' ')

test('two windows share one worker; the same key from both plays once', { skip, timeout: 20000 }, async () => {
  const { w, readPlayed, close } = windows(2)
  try {
    await until(() => w.every((x) => x.rt.state().worker === 'up'), 'both connected')
    const started = w.flatMap((x) => x.ctx.processes.spawned).filter((p) => !p.exited || p.exitCode === 0)
    const results = await Promise.all(w.map((x, i) => x.rt.say({ id: `m${i}`, key: 'inbox:anna:1', kind: 'inbox', text: 'Mail from Anna: the contract is signed.', lang: 'en', voice: 'af_heart', speed: 1 })))
    assert.deepEqual(results.map((r) => r.result).sort(), ['duplicate', 'played'])
    assert.equal(readPlayed().filter((p) => p.kind === 'inbox').length, 1)
    // One live worker: every spawn but one ended (LOCKED) or there was only one.
    const alive = w.flatMap((x) => x.ctx.processes.spawned).filter((p) => !p.exited)
    assert.equal(alive.length, 1, `live workers: ${alive.length} of ${started.length}`)
    // Both windows hear the playing events (each filters to its own tabs).
    assert.ok(w.every((x) => x.events.playing.some((p) => p.id === 'm0' || p.id === 'm1')))
  } finally {
    close()
  }
})

test('a newer reply replaces the one playing; stop({ tabId }) stops only that tab', { skip, timeout: 20000 }, async () => {
  const { w, close } = windows(1)
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const first = rt.say(reply('r1', long(80)))
    await until(() => w[0].events.playing.some((p) => p.id === 'r1' && p.playing), 'r1 playing')
    const second = rt.say(reply('r2', 'Newer reply.'))
    assert.equal((await first).result, 'replaced')
    assert.equal((await second).result, 'played')

    const a = rt.say(reply('a', long(80), 't1'))
    const b = rt.say(reply('b', 'The other tab waits its turn.', 't2'))
    await until(() => w[0].events.playing.some((p) => p.id === 'a' && p.playing), 'a playing')
    rt.stop({ tabId: 't1' })
    assert.equal((await a).result, 'stopped')
    assert.equal((await b).result, 'played')
    assert.deepEqual(w[0].events.playing.find((p) => p.id === 'b'), { id: 'b', tabId: 't2', playing: true })
  } finally {
    close()
  }
})

test('an inbox item waiting past the max age is dropped', { skip, timeout: 20000 }, async () => {
  // One long piece (no sentence end) keeps the reply from reaching a piece boundary for about a second.
  const { w, close } = windows(1, { workerArgs: ['--max-age', '0.2'] })
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')
    const r = rt.say(reply('r', `Start. ${words}.`))
    await until(() => w[0].events.playing.some((p) => p.id === 'r' && p.playing), 'playing')
    await sleep(30)
    const item = await rt.say({ id: 'i', key: 'k-old', kind: 'inbox', text: 'Mail from Anna.', lang: 'en', voice: 'af_heart', speed: 1 })
    assert.equal(item.result, 'dropped')
    assert.match(item.reason, /waited over/)
    assert.equal((await r).result, 'played')
  } finally {
    close()
  }
})

test('a killed worker restarts with a growing delay, and the state says why meanwhile', { skip, timeout: 20000 }, async () => {
  const { w, close } = windows(1)
  const { rt, ctx, events } = w[0]
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const times = []
    for (let i = 0; i < 3; i++) {
      const live = ctx.processes.spawned.find((p) => !p.exited)
      const before = ctx.processes.spawned.length
      live.kill()
      const killedAt = Date.now()
      await until(() => rt.state().phase === 'error', 'error state')
      assert.match(rt.state().error, /the voice process stopped/)
      await until(() => ctx.processes.spawned.length > before && rt.state().worker === 'up', 'up again')
      times.push(Date.now() - killedAt)
    }
    assert.ok(times[0] >= 90, `first delay ${times[0]}`)
    assert.ok(times[1] >= 190 && times[2] >= 390, `delays ${times}`)
    assert.equal(rt.state().phase, 'ready')
    assert.ok(events.states.some((s) => s.phase === 'error'))
  } finally {
    close()
  }
})

test("a window closing takes its worker; the other window starts one and goes on", { skip, timeout: 20000 }, async () => {
  const { w, close } = windows(2)
  try {
    await until(() => w.every((x) => x.rt.state().worker === 'up'), 'both up')
    const owner = w.find((x) => x.ctx.processes.spawned.some((p) => !p.exited))
    const other = w.find((x) => x !== owner)
    owner.rt.close()
    await until(() => other.ctx.processes.spawned.some((p) => !p.exited) && other.rt.state().worker === 'up', 'the other window took over')
    assert.equal(other.rt.state().phase, 'ready')
    assert.equal((await other.rt.say(reply('x', 'Still here.'))).result, 'played')
  } finally {
    close()
  }
})

test('when the worker dies, an unanswered announcement goes to the next one; a reply does not', { skip, timeout: 20000 }, async () => {
  const { w, readPlayed, close } = windows(1, { workerArgs: [] })
  const { rt, ctx } = w[0]
  try {
    await until(() => rt.state().worker === 'up', 'up')
    // One long piece: the announcement behind it cannot cut in before the kill.
    const words = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ')
    const r = rt.say(reply('r', `Start. ${words}.`))
    await until(() => readPlayed().some((p) => p.id === 'r' && p.piece !== 'Start.'), 'the long piece playing')
    const m = rt.say({ id: 'm', key: 'cal:standup', kind: 'calendar', text: 'Standup in 2 minutes.', lang: 'en', voice: 'af_heart', speed: 1 })
    await sleep(50)
    ctx.processes.spawned.find((p) => !p.exited).kill()
    assert.deepEqual(await r, { result: 'stopped', reason: 'the voice process stopped' })
    assert.equal((await m).result, 'played')
    assert.equal(readPlayed().filter((p) => p.id === 'm').length, 1)
  } finally {
    close()
  }
})

test('remove from a window that does not own the worker: the worker goes, nothing starts again, nothing is left', { skip, timeout: 20000 }, async () => {
  // The app's poll (2 s), so the owner still believes the voices are installed when its worker goes.
  const { w, L, close } = windows(2, { timings: { poll: 5000 } })
  try {
    await until(() => w.every((x) => x.rt.state().worker === 'up'), 'both up')
    const owner = w.find((x) => x.ctx.processes.spawned.some((p) => !p.exited))
    const other = w.find((x) => x !== owner)
    const played = path.join(path.dirname(L.rt), 'played.jsonl')
    fs.rmSync(played, { force: true })
    assert.deepEqual(await other.rt.remove(), { ok: true })
    await sleep(600) // longer than a poll, a retry and a backoff step: nothing may come back meanwhile
    const live = w.flatMap((x) => x.ctx.processes.spawned).filter((p) => !p.exited)
    assert.equal(live.length, 0, 'no worker alive')
    assert.deepEqual(fs.readdirSync(path.dirname(L.rt)), [])
    for (const x of w) assert.equal(x.rt.state().phase, 'missing')
  } finally {
    close()
  }
})

test('remove from the window that owns the worker: the same', { skip, timeout: 20000 }, async () => {
  const { w, L, close } = windows(2, { timings: { poll: 5000 } })
  try {
    await until(() => w.every((x) => x.rt.state().worker === 'up'), 'both up')
    const owner = w.find((x) => x.ctx.processes.spawned.some((p) => !p.exited))
    fs.rmSync(path.join(path.dirname(L.rt), 'played.jsonl'), { force: true })
    assert.deepEqual(await owner.rt.remove(), { ok: true })
    await sleep(600)
    assert.equal(w.flatMap((x) => x.ctx.processes.spawned).filter((p) => !p.exited).length, 0, 'no worker alive')
    assert.deepEqual(fs.readdirSync(path.dirname(L.rt)), [])
  } finally {
    close()
  }
})

test('an announcement cuts into a reply, which goes on after it', { skip, timeout: 20000 }, async () => {
  const { w, readPlayed, close } = windows(1)
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const r = rt.say(reply('r', `First piece. ${long(30)}`))
    await until(() => readPlayed().length > 0, 'first piece')
    const m = await rt.say({ id: 'm', key: 'cal:1', kind: 'calendar', text: 'Standup in 2 minutes.', lang: 'en', voice: 'af_heart', speed: 1 })
    assert.equal(m.result, 'played')
    assert.equal((await r).result, 'played')
    const order = readPlayed().map((p) => p.id)
    assert.ok(order.indexOf('m') > 0 && order.lastIndexOf('r') > order.indexOf('m'), order.join(','))
  } finally {
    close()
  }
})

test('sample plays the voice it is given and replaces what plays', { skip, timeout: 20000 }, async () => {
  const { w, readPlayed, close } = windows(1, { russian: true })
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const r = rt.say(reply('r', long(80)))
    await until(() => readPlayed().length > 0, 'reply playing')
    const s = await rt.sample({ lang: 'ru', voice: 'baya', speed: 1.2 })
    assert.equal(s.result, 'played')
    assert.equal((await r).result, 'replaced')
    const said = readPlayed().filter((p) => p.kind === 'sample')
    assert.ok(said.length && said.every((p) => p.lang === 'ru' && p.voice === 'baya' && p.speed === 1.2))
  } finally {
    close()
  }
})

test('say before an install, or in Russian without its voices, fails with a reason and never throws', { skip, timeout: 20000 }, async () => {
  const appDataDir = tmp()
  const rt = createRuntime(makeCtx({ appDataDir, store: sharedStore() }), {}, { facts: FACTS, python: PYTHON, timings: T, playerExists: () => true })
  try {
    assert.equal(rt.state().phase, 'missing')
    assert.deepEqual(await rt.say(reply('a', 'Hi.')), { result: 'failed', reason: 'the voices are not installed' })
    fakeInstalled(appDataDir)
    await until(() => rt.state().phase === 'ready', 'ready after the markers appear')
    assert.deepEqual(await rt.say({ ...reply('b', 'Привет.'), lang: 'ru', voice: 'xenia' }), { result: 'failed', reason: 'the Russian voices are not installed' })
  } finally {
    rt.close()
  }
})

test('an unsupported computer: state says so, no install, no worker', async () => {
  const appDataDir = tmp()
  const ctx = makeCtx({ appDataDir, store: sharedStore() })
  const rt = createRuntime(ctx, {}, { facts: { platform: 'darwin', arch: 'x64', darwinMajor: 24 } })
  try {
    const s = rt.state()
    assert.equal(s.supported, false)
    assert.equal(s.phase, 'error')
    assert.equal(s.error, 'not supported on this computer')
    assert.deepEqual(await rt.install({}), { ok: false, error: 'not supported on this computer' })
    assert.equal((await rt.say(reply('a', 'Hi.'))).result, 'failed')
    assert.equal(ctx.processes.spawned.length, 0)
  } finally {
    rt.close()
  }
})

test('sayMessage refuses what the worker would not take', () => {
  const ok = reply('a', 'Hi.')
  assert.equal(typeof sayMessage(ok), 'object')
  for (const bad of [{ id: '' }, { kind: 'shell' }, { lang: 'de' }, { voice: 'af_nobody' }, { voice: 'xenia' }, { speed: 3 }, { text: '  ' }, { key: '' }, { tabId: 5 }, { stamp: NaN }]) {
    assert.equal(typeof sayMessage({ ...ok, ...bad }), 'string', JSON.stringify(bad))
  }
  assert.equal(sayMessage({ ...ok, speed: undefined }).speed, 1)
})
