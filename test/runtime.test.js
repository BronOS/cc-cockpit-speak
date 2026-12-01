'use strict'
// The runtime against the real worker (worker/speak_worker.py with --fake-voice: silence, no player, no sound):
// two windows share one worker, the order rules seen from the host, restarts with a growing delay, the refusals.

const test = require('node:test')
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { tmp, cleanup, onCleanup, sharedStore, makeCtx, until, sleep, PYTHON } = require('./helpers')
const { createRuntime, sayMessage, cut } = require('../lib/runtime')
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
  const played = path.join(tmp(), 'played.jsonl') // outside appDataDir: it holds the pieces' text, the app's files never do
  const out = []
  for (let i = 0; i < n; i++) {
    const ctx = makeCtx({ appDataDir, store })
    const events = { states: [], playing: [], recent: [] }
    const rt = createRuntime(ctx, { onState: (s) => events.states.push(s), onPlaying: (p) => events.playing.push(p), onRecent: (l) => events.recent.push(l) }, {
      facts: FACTS,
      python: PYTHON,
      workerArgs: ['--fake-voice', '0.01', '--fake-log', played, ...workerArgs],
      timings: { ...T, ...timings },
      playerExists: () => true,
    })
    out.push({ rt, ctx, events })
  }
  const readPlayed = () => (fs.existsSync(played) ? fs.readFileSync(played, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  return { w: out, L, appDataDir, store, readPlayed, close: () => out.forEach((x) => x.rt.close()) }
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

test('the voices gone under a say that waits for its answer (Remove elsewhere, seen by the poll): it is answered stopped', { skip, timeout: 20000 }, async () => {
  // Remove deletes the markers first and quits the worker after: a window whose poll lands in between drops its
  // connection itself, and the worker's answers never reach it.
  const { w, L, close } = windows(1, { timings: { poll: 100 } })
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const p = rt.say(reply('s1', long(80), 't1'))
    await until(() => w[0].events.playing.some((e) => e.id === 's1'), 'said')
    for (const lang of ['ru', 'en']) fs.rmSync(L.marker(lang), { force: true })
    const r = await Promise.race([p, sleep(3000).then(() => ({ result: 'still waiting' }))])
    assert.equal(r.result, 'stopped')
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

// ---------- the Recent panel's part ----------

const mail = (id, key, text, extra = {}) => ({ id, key, kind: 'inbox', text, lang: 'en', voice: 'af_heart', speed: 1, ...extra })
const ids = (list) => list.map((r) => r.id)

test('what is said in two windows is listed in both, newest first, with its label and text', { skip, timeout: 20000 }, async () => {
  const { w, close } = windows(2)
  try {
    await until(() => w.every((x) => x.rt.state().worker === 'up'), 'both up')
    assert.equal((await w[0].rt.say(reply('r', 'The tests pass.', 't1', { label: 'Reply · speak / runtime' }))).result, 'played')
    assert.equal((await w[1].rt.say(mail('m', 'inbox:1', 'Mail from Anna.', { label: 'Mail from Anna' }))).result, 'played')
    assert.equal((await w[1].rt.say({ id: 'c', key: 'cal:1', kind: 'calendar', text: 'Standup in 2 minutes.', lang: 'en', voice: 'af_heart', speed: 1, label: 'Standup in 2 minutes.' })).result, 'played')
    await until(() => w.every((x) => ids(x.rt.recent()).join() === 'c,m,r' && x.rt.recent().every((row) => row.result === 'played')), 'both lists')
    for (const x of w) {
      const r = x.rt.recent()[2]
      assert.deepEqual({ ...r, at: typeof r.at }, { id: 'r', kind: 'reply', tabId: 't1', label: 'Reply · speak / runtime', text: 'The tests pass.', lang: 'en', at: 'number', result: 'played' })
      assert.ok(x.events.recent.length > 0, 'onRecent called')
    }
  } finally {
    close()
  }
})

test('a 21st item drops the oldest', { skip, timeout: 30000 }, async () => {
  const { w, close } = windows(1)
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    for (let i = 0; i < 21; i++) assert.equal((await rt.say(reply(`r${i}`, `Reply ${i}.`, `t${i}`))).result, 'played')
    await until(() => rt.recent().length === 20 && rt.recent()[0].id === 'r20' && rt.recent()[0].result, 'twenty')
    assert.ok(!ids(rt.recent()).includes('r0'))
  } finally {
    close()
  }
})

test('repeat replays the exact text, lang, voice and speed; never deduped; an unknown id fails', { skip, timeout: 20000 }, async () => {
  const { w, readPlayed, close } = windows(1, { russian: true })
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const said = { id: 't', key: 'reply:t1:9', kind: 'reply', tabId: 't1', text: 'Privet. Vse testy proshli.', lang: 'ru', voice: 'baya', speed: 1.3 }
    assert.equal((await rt.say(said)).result, 'played')
    await until(() => rt.recent()[0] && rt.recent()[0].result === 'played', 'listed')
    const first = readPlayed().filter((p) => p.id === 't')
    assert.deepEqual(await rt.repeat('t'), { result: 'played' })
    assert.deepEqual(await rt.repeat('t'), { result: 'played' })
    const all = readPlayed().filter((p) => p.id === 't')
    assert.equal(all.length, first.length * 3)
    for (const p of all) assert.deepEqual([p.lang, p.voice, p.speed], ['ru', 'baya', 1.3])
    assert.deepEqual(all.map((p) => p.piece), [...first, ...first, ...first].map((p) => p.piece))
    assert.deepEqual(ids(rt.recent()), ['t'])
    assert.deepEqual(await rt.repeat('nope'), { result: 'failed', reason: 'not in the recent list' })
  } finally {
    close()
  }
})

test('stop({ id }) stops the playing item at once; the next queued item plays', { skip, timeout: 20000 }, async () => {
  const { w, close } = windows(1)
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const a = rt.say(reply('a', long(80), 't1'))
    const b = rt.say(reply('b', 'Next in line.', 't2'))
    await until(() => w[0].events.playing.some((p) => p.id === 'a' && p.playing), 'a playing')
    const t0 = Date.now()
    rt.stop({ id: 'a' })
    assert.equal((await a).result, 'stopped')
    assert.ok(Date.now() - t0 < 1000, 'at once')
    assert.equal((await b).result, 'played')
    await until(() => (rt.recent().find((r) => r.id === 'a') || {}).result === 'stopped', 'listed as stopped')
  } finally {
    close()
  }
})

test('progress: piece n of m and a time left; the state has the worker pid and the queue length', { skip, timeout: 20000 }, async () => {
  const { w, close } = windows(1)
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const pid = w[0].ctx.processes.spawned.find((p) => !p.exited).pid
    assert.equal(rt.state().workerPid, pid)
    assert.equal(rt.state().queueLength, 0)
    const a = rt.say(reply('a', long(40), 't1'))
    const b = rt.say(reply('b', 'Waits.', 't2'))
    await until(() => rt.state().queueLength === 1, 'one waiting')
    await a
    await b
    await until(() => rt.state().queueLength === 0, 'none waiting')
    const prog = w[0].events.playing.filter((p) => p.id === 'a' && p.piece)
    assert.ok(prog.length > 1)
    assert.deepEqual(prog.map((p) => p.piece), prog.map((_, i) => i + 1))
    assert.ok(prog.every((p) => p.pieces === prog.length && Number.isInteger(p.leftMs) && p.leftMs >= 0))
  } finally {
    close()
  }
})

test('no text in speak.log or any file under appDataDir, before or after a worker restart (Recent stays in memory)', { skip, timeout: 20000 }, async () => {
  const marker = 'Quokka marker phrase'
  const { w, appDataDir, close } = windows(1)
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up', 'up')
    assert.equal((await rt.say(reply('a', `${marker} one. And more.`, 't1', { label: `${marker} label` }))).result, 'played')
    assert.equal((await rt.repeat('a')).result, 'played')
    // The failure path too: a piece the voice cannot say (its error goes to the worker's own log).
    const u = await rt.say(reply('u', `${marker} UNSAYABLE.`, 't2'))
    assert.equal(u.result, 'failed')
    assert.ok(!JSON.stringify(u).includes('Quokka'), 'the reason names no text')
    const files = []
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.isFile() && files.push(path.join(d, e.name))))
    walk(appDataDir)
    const log = path.join(appDataDir, 'speak.log')
    assert.ok(files.includes(log), 'speak.log written')
    for (const f of files) assert.ok(!fs.readFileSync(f).includes('Quokka'), `text in ${path.relative(appDataDir, f)}`)
    const evs = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(['say', 'queued', 'play-start', 'play-end'].every((ev) => evs.some((e) => e.ev === ev && e.id === 'a')))
    const pidBefore = rt.state().workerPid
    w[0].ctx.processes.spawned.find((p) => !p.exited).kill()
    await until(() => rt.state().worker === 'up' && rt.state().workerPid !== pidBefore, 'a new worker')
    assert.deepEqual(rt.recent().map((r) => r.id), ['u', 'a'], 'kept in memory and seeded into the new worker')
    await until(() => fs.readFileSync(log, 'utf8').includes('"restart"'), 'the restart logged')
    const after = []
    const walk2 = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk2(path.join(d, e.name)) : e.isFile() && after.push(path.join(d, e.name))))
    walk2(appDataDir)
    for (const f of after) assert.ok(!fs.readFileSync(f).includes('Quokka'), `text in ${path.relative(appDataDir, f)} after the restart`)
  } finally {
    close()
  }
})

test('test-mode.json: recordings instead of sound, only while the file is there; gone at worker stop and by Remove', { skip, timeout: 30000 }, async () => {
  const { w, appDataDir, close } = windows(1)
  const rt = w[0].rt
  const rec = path.join(appDataDir, 'test-recordings')
  const sw = path.join(appDataDir, 'test-mode.json')
  const wavs = () => (fs.existsSync(rec) ? fs.readdirSync(rec).filter((f) => f.endsWith('.wav')) : [])
  try {
    await until(() => rt.state().worker === 'up', 'up')
    assert.equal(rt.state().testMode, false)
    const first = w[0].ctx.processes.spawned.length
    fs.writeFileSync(sw, JSON.stringify({ recorder: true }))
    // The worker in the wrong mode goes; the next one records.
    await until(() => rt.state().testMode === true && rt.state().worker === 'up' && w[0].ctx.processes.spawned.length > first, 'a recording worker')
    assert.equal((await rt.say(reply('a', 'One. Two.', 't1'))).result, 'played')
    assert.equal(wavs().length, 2)
    assert.equal(fs.readFileSync(path.join(rec, wavs()[0])).subarray(0, 4).toString(), 'RIFF')
    const evs = fs.readFileSync(path.join(appDataDir, 'speak.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(evs.filter((e) => e.ev === 'recorded' && e.id === 'a').length, 2)
    // Removed mid-run: nothing more is written, and the worker goes (the next one plays again).
    const recording = w[0].ctx.processes.spawned.length
    fs.rmSync(sw)
    await until(() => rt.state().testMode === false && rt.state().worker === 'up' && w[0].ctx.processes.spawned.length > recording, 'back to playing')
    assert.deepEqual(wavs(), [], 'the recording worker took its recordings with it')
    assert.equal((await rt.say(reply('b', 'Three.', 't1'))).result, 'played')
    assert.deepEqual(wavs(), [])
    // Remove deletes the recordings and keeps the switch.
    const playingOne = w[0].ctx.processes.spawned.length
    fs.writeFileSync(sw, JSON.stringify({ recorder: true }))
    await until(() => rt.state().testMode === true && rt.state().worker === 'up' && w[0].ctx.processes.spawned.length > playingOne, 'recording again')
    assert.equal((await rt.say(reply('c', 'Four.', 't1'))).result, 'played')
    assert.equal(wavs().length, 1)
    assert.deepEqual(await rt.remove(), { ok: true })
    assert.ok(!fs.existsSync(rec))
    assert.ok(fs.existsSync(sw))
  } finally {
    close()
  }
})

test('a window closing takes the recordings of the worker it ran', { skip, timeout: 20000 }, async () => {
  const { w, appDataDir, close } = windows(1)
  fs.writeFileSync(path.join(appDataDir, 'test-mode.json'), '{"recorder": true}')
  const rt = w[0].rt
  try {
    await until(() => rt.state().worker === 'up' && rt.state().testMode, 'up, recording')
    assert.equal((await rt.say(reply('a', 'One.', 't1'))).result, 'played')
    assert.ok(fs.readdirSync(path.join(appDataDir, 'test-recordings')).length > 0)
  } finally {
    close()
  }
  assert.ok(!fs.existsSync(path.join(appDataDir, 'test-recordings')))
})

test('test mode is only a small regular file saying recorder: true', { skip, timeout: 20000 }, async () => {
  const appDataDir = tmp()
  const sw = path.join(appDataDir, 'test-mode.json')
  const cases = [
    ['{"recorder": "yes"}', false],
    ['not json', false],
    ['{"recorder": true}', true],
    [JSON.stringify({ recorder: true, pad: 'x'.repeat(5000) }), false],
  ]
  for (const [body, want] of cases) {
    fs.writeFileSync(sw, body)
    const rt = createRuntime(makeCtx({ appDataDir, store: sharedStore() }), {}, { facts: FACTS, python: PYTHON, timings: T, playerExists: () => true })
    await until(() => rt.state().phase !== undefined && rt.state().testMode === want, `${body.slice(0, 30)} -> ${want}`)
    rt.close()
  }
  fs.rmSync(sw)
  fs.writeFileSync(path.join(appDataDir, 'real.json'), '{"recorder": true}')
  fs.symlinkSync(path.join(appDataDir, 'real.json'), sw)
  const rt = createRuntime(makeCtx({ appDataDir, store: sharedStore() }), {}, { facts: FACTS, python: PYTHON, timings: T, playerExists: () => true })
  await sleep(250)
  assert.equal(rt.state().testMode, false, 'a link is not the switch')
  rt.close()
})

test('a window that connects mid-item finds it in state().playing; it clears when the item ends', { skip, timeout: 20000 }, async () => {
  const { w, close } = windows(1)
  const rt = w[0].rt
  let late = null
  try {
    await until(() => rt.state().worker === 'up', 'up')
    const a = rt.say(reply('a', long(40), 't1'))
    await until(() => rt.state().playing && rt.state().playing.piece >= 2, 'playing, piece 2')
    const ctx2 = makeCtx({ appDataDir: w[0].ctx.appDataDir, store: sharedStore() })
    late = createRuntime(ctx2, {}, { facts: FACTS, python: PYTHON, timings: T, playerExists: () => true })
    await until(() => late.state().playing, 'the late window sees it')
    const p = late.state().playing
    assert.deepEqual(Object.keys(p).sort(), ['id', 'leftMs', 'piece', 'pieces', 'tabId'])
    assert.equal(p.id, 'a')
    assert.equal(p.tabId, 't1')
    await a
    await until(() => rt.state().playing === null && late.state().playing === null, 'cleared in both')
    const ends = w[0].events.playing.filter((e) => e.id === 'a')
    assert.equal(ends.at(-1).playing, false)
    assert.deepEqual(Object.keys(ends.find((e) => e.piece)).sort(), ['id', 'leftMs', 'piece', 'pieces', 'playing', 'tabId'])
  } finally {
    if (late) late.close()
    close()
  }
})

test('the backoff measures with the injected clock', { skip, timeout: 20000 }, async () => {
  // A worker "up" for 10 minutes by the clock dies: not an early death, so it starts again at once.
  let offset = 0
  const appDataDir = tmp()
  fakeInstalled(appDataDir)
  const ctx = makeCtx({ appDataDir, store: sharedStore() })
  const rt = createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: { ...T, earlyDeath: 30000, backoffMin: 5000 }, playerExists: () => true, now: () => Date.now() + offset })
  try {
    await until(() => rt.state().worker === 'up', 'up')
    offset = 10 * 60000
    ctx.processes.spawned.find((p) => !p.exited).kill()
    await until(() => ctx.processes.spawned.length === 2 && rt.state().worker === 'up', 'restarted at once (no 5 s backoff)')
    assert.equal(rt.state().error, undefined)
  } finally {
    rt.close()
  }
})

test("test mode in two windows: a spawn that loses the lock leaves the live worker's recordings alone", { skip, timeout: 30000 }, async () => {
  const { w, L, appDataDir, store, close } = windows(2)
  fs.writeFileSync(path.join(appDataDir, 'test-mode.json'), '{"recorder": true}')
  const rec = path.join(appDataDir, 'test-recordings')
  let third = null
  try {
    await until(() => w.every((x) => x.rt.state().worker === 'up' && x.rt.state().testMode), 'both up, recording')
    // The switch was written after the start: the first worker goes and a recording one takes over.
    await until(() => w.flatMap((x) => x.ctx.processes.spawned).length >= 2 && w.every((x) => x.rt.state().worker === 'up'), 'a recording worker')
    const r = await Promise.all([w[0].rt.say(reply('a', 'One.', 't1')), w[1].rt.say(reply('b', 'Two.', 't2'))])
    assert.deepEqual(r.map((x) => x.result), ['played', 'played'])
    const before = fs.readdirSync(rec).sort()
    assert.equal(before.length, 2)
    // A third window that cannot reach the socket starts its own worker, which loses the lock.
    const sockAside = L.socket + '.aside'
    fs.renameSync(L.socket, sockAside)
    const ctx3 = makeCtx({ appDataDir, store })
    third = createRuntime(ctx3, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: T, playerExists: () => true })
    await until(() => ctx3.processes.spawned.length > 0 && ctx3.processes.spawned[0].exited, 'the third spawn exits')
    const code = await new Promise((resolve) => ctx3.processes.spawned[0].onExit((e) => resolve(e.code)))
    assert.equal(code, 75, 'it lost the lock')
    fs.renameSync(sockAside, L.socket)
    await until(() => third.state().worker === 'up', 'the third window connects')
    assert.deepEqual(fs.readdirSync(rec).sort(), before)
    assert.equal([...w, { ctx: ctx3 }].flatMap((x) => x.ctx.processes.spawned).filter((p) => !p.exited).length, 1)
  } finally {
    if (third) third.close()
    close()
  }
})

test('the test switch flipping is a clean stop: no error and no backoff, with the app\'s timings', { skip, timeout: 30000 }, async () => {
  const { w, appDataDir, close } = windows(1, { timings: { earlyDeath: 30000, backoffMin: 1000, backoffMax: 60000 } })
  const rt = w[0].rt
  const sw = path.join(appDataDir, 'test-mode.json')
  try {
    await until(() => rt.state().worker === 'up', 'up')
    for (let i = 0; i < 3; i++) {
      const n = w[0].ctx.processes.spawned.length
      const states = w[0].events.states.length
      if (i % 2 === 0) fs.writeFileSync(sw, '{"recorder": true}')
      else fs.rmSync(sw)
      const t0 = Date.now()
      await until(() => w[0].ctx.processes.spawned.length > n && rt.state().worker === 'up', `flip ${i}`)
      assert.ok(Date.now() - t0 < 900, `flip ${i} restarted at once (${Date.now() - t0} ms)`)
      assert.ok(w[0].events.states.slice(states).every((st) => st.phase !== 'error'), 'never an error state')
    }
  } finally {
    close()
  }
})

test('autopilot: played like an announcement, listed with its tab, not cut off when that tab starts its turn', { skip, timeout: 20000 }, async () => {
  const { w, close } = windows(2)
  try {
    await until(() => w.every((x) => x.rt.state().worker === 'up'), 'both up')
    const ap = (id) => ({ id, key: 'ap:run-7', kind: 'autopilot', tabId: 'tab-ap', text: 'Autopilot is on it: Fix the login page.', lang: 'en', voice: 'af_heart', speed: 1, label: 'Autopilot · Fix the login page' })
    const both = Promise.all([w[0].rt.say(ap('a0')), w[1].rt.say(ap('a1'))])
    w[0].rt.stop({ tabId: 'tab-ap' }) // the tab it opened starts working at once
    assert.deepEqual((await both).map((r) => r.result).sort(), ['duplicate', 'played'])
    await until(() => w.every((x) => x.rt.recent()[0] && x.rt.recent()[0].result === 'played'), 'listed in both')
    for (const x of w) {
      const row = x.rt.recent()[0]
      assert.deepEqual([row.kind, row.tabId, row.label], ['autopilot', 'tab-ap', 'Autopilot · Fix the login page'])
    }
    assert.equal(sayMessage({ id: 'x', kind: 'autopilot', tabId: 't', text: 'Hi.', lang: 'en', voice: 'af_heart' }).kind, 'autopilot')
  } finally {
    close()
  }
})

// ---------- edges: the socket path and folder, waits, cuts, what a killed worker leaves ----------

function oneWindow(appDataDir, extra = {}) {
  fakeInstalled(appDataDir)
  const played = path.join(tmp(), 'played.jsonl')
  const ctx = makeCtx({ appDataDir, store: sharedStore() })
  const rt = createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01', '--fake-log', played], timings: T, playerExists: () => true, ...extra })
  const readPlayed = () => (fs.existsSync(played) ? fs.readFileSync(played, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  return { rt, ctx, readPlayed }
}

function dataDirWithSocketOf(n) {
  const base = tmp()
  const pad = n - Buffer.byteLength(base) - 1 - '/runtime/run/s.sock'.length
  const dir = path.join(base, 'd'.repeat(pad))
  fs.mkdirSync(dir)
  return dir
}

test('a data folder whose socket path is 101 bytes (this Mac\'s real one): the worker starts and speaks', { skip, timeout: 20000 }, async () => {
  const appDataDir = dataDirWithSocketOf(101)
  assert.equal(inst.layout(appDataDir, KEY, { env: {} }).socketDir, null, 'in place: nothing in the temp dir')
  const { rt } = oneWindow(appDataDir, { env: {} })
  try {
    await until(() => rt.state().worker === 'up', 'up')
    assert.equal((await rt.say(reply('a', 'Hello.'))).result, 'played')
  } finally {
    rt.close()
  }
})

test('a socket folder that is not ours is never connected to and nothing starts', { skip, timeout: 20000 }, async () => {
  const appDataDir = dataDirWithSocketOf(110) // too long: the socket moves to a folder of its own
  const tmpdir = tmp()
  const L = inst.layout(appDataDir, KEY, { tmpdir, env: {} })
  fs.symlinkSync(tmp(), L.socketDir) // someone's folder in its place
  const { rt, ctx } = oneWindow(appDataDir, { tmpdir, env: {} })
  try {
    await until(() => rt.state().phase === 'error', 'refused')
    assert.match(rt.state().error, /not this user's own/)
    await sleep(300)
    assert.equal(ctx.processes.spawned.length, 0)
  } finally {
    rt.close()
  }
})

test('a say waiting for the worker to start is stopped by Stop, Pause all or a new prompt in its tab, and never plays', { skip, timeout: 20000 }, async () => {
  const { rt, readPlayed } = oneWindow(tmp())
  try {
    // Asked at once: the worker is still starting.
    const a = rt.say(reply('a', 'The tab moved on.', 't1'))
    const b = rt.say(reply('b', 'Paused.', 't2'))
    const c = rt.say({ id: 'c', key: 'k-c', kind: 'inbox', text: 'Mail.', lang: 'en', voice: 'af_heart', speed: 1 })
    const keep = rt.say(reply('keep', 'Still wanted.', 't3'))
    assert.notEqual(rt.state().worker, 'up')
    rt.stop({ tabId: 't1' }) // the tab's next prompt
    rt.stop({ id: 'b' })
    rt.stop({ kind: 'inbox' })
    assert.deepEqual(await a, { result: 'stopped' })
    assert.deepEqual(await b, { result: 'stopped' })
    assert.deepEqual(await c, { result: 'stopped' })
    assert.equal((await keep).result, 'played')
    const all = rt.say(reply('d', 'Pause all.', 't4'))
    rt.stop({})
    assert.equal((await all).result, 'stopped')
    assert.deepEqual([...new Set(readPlayed().map((p) => p.id))], ['keep'])
  } finally {
    rt.close()
  }
})

test('labels and texts are cut by whole characters: an emoji at the cut is dropped, never halved', () => {
  const smile = String.fromCodePoint(0x1f600)
  assert.equal(cut('ab' + smile, 3), 'ab')
  assert.equal(cut('ab' + smile, 4), 'ab' + smile)
  assert.equal(cut('abc', 3), 'abc')
  const label = 'x'.repeat(199) + smile + 'tail'
  const msg = sayMessage({ id: 'i', kind: 'reply', text: 'Hi.', lang: 'en', voice: 'af_heart', label })
  assert.equal(msg.label, 'x'.repeat(199))
  const last = msg.label.charCodeAt(msg.label.length - 1)
  assert.ok(!(last >= 0xd800 && last <= 0xdfff))
})

test('a window closing mid-reply leaves no piece audio in run/tmp', { skip, timeout: 20000 }, async () => {
  const appDataDir = tmp()
  const { rt, ctx } = oneWindow(appDataDir)
  const L = inst.layout(appDataDir, KEY)
  await until(() => rt.state().worker === 'up', 'up')
  const p = rt.say(reply('a', long(80), 't1'))
  await until(() => fs.readdirSync(path.join(L.run, 'tmp')).length > 0, 'pieces on disk')
  rt.close()
  await p
  await until(() => ctx.processes.spawned.every((x) => x.exited), 'the worker gone')
  assert.deepEqual(fs.readdirSync(path.join(L.run, 'tmp')), [])
})

test('close() while a repeat waits for the worker: it fails, never plays', { skip, timeout: 20000 }, async () => {
  const { rt, ctx } = oneWindow(tmp())
  try {
    await until(() => rt.state().worker === 'up', 'up')
    assert.equal((await rt.say(reply('a', 'Once.'))).result, 'played')
    await until(() => rt.recent().length === 1, 'listed')
    ctx.processes.spawned.find((x) => !x.exited).kill()
    await until(() => rt.state().worker !== 'up', 'down')
    const r = rt.repeat('a')
    rt.close()
    assert.equal((await r).result, 'failed')
  } finally {
    rt.close()
  }
})

test('an install starts by removing part files a killed install left', { skip }, async () => {
  const L = inst.layout(tmp(), KEY)
  for (const d of [L.models, L.dl]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(L.models, 'v5_ru.pt.part'), 'half')
  fs.writeFileSync(path.join(L.dl, 'uv.tar.gz.part'), 'half')
  fs.writeFileSync(path.join(L.models, 'kept.bin'), 'whole')
  await assert.rejects(inst.install('ru', { L, key: KEY, processes: makeCtx({ appDataDir: tmp(), store: sharedStore() }).processes }), /English voice first/)
  assert.deepEqual(fs.readdirSync(L.models), ['kept.bin'])
  assert.ok(!fs.existsSync(L.dl) || fs.readdirSync(L.dl).length === 0)
})

test('a data folder too long for its socket: the worker speaks from a moved private folder, and Remove deletes it', { skip, timeout: 20000 }, async () => {
  const appDataDir = dataDirWithSocketOf(110)
  const tmpdir = tmp()
  const L = inst.layout(appDataDir, KEY, { tmpdir, env: {} })
  const { rt } = oneWindow(appDataDir, { tmpdir, env: {} })
  try {
    await until(() => rt.state().worker === 'up', 'up')
    assert.equal(fs.statSync(L.socketDir).mode & 0o777, 0o700)
    assert.equal((await rt.say(reply('a', 'Hello.'))).result, 'played')
    assert.deepEqual(await rt.remove(), { ok: true })
    assert.ok(!fs.existsSync(L.socketDir))
  } finally {
    rt.close()
  }
})

// ---------- languages ----------

test('every language has its voices and a default among them; a voice of another language is refused', () => {
  assert.deepEqual(pins.LANGS, ['en', 'ru', 'es', 'fr', 'it', 'pt-br', 'hi'])
  for (const lang of pins.LANGS) {
    const ids = pins.VOICES[lang].map((v) => v.id)
    assert.ok(ids.length > 0, lang)
    assert.equal(new Set(ids).size, ids.length, lang + ': no id twice')
    assert.ok(ids.includes(pins.DEFAULT_VOICE[lang]), lang + ': its default is one of its voices')
    for (const v of pins.VOICES[lang]) assert.ok(v.label && v.accent && (v.sex === 'female' || v.sex === 'male'), v.id)
    const base = { id: 'x', kind: 'reply', text: 'Hi.', lang }
    assert.equal(typeof sayMessage({ ...base, voice: pins.DEFAULT_VOICE[lang] }), 'object', lang)
  }
  const ask = (lang, voice) => sayMessage({ id: 'x', kind: 'reply', text: 'Hi.', lang, voice })
  assert.equal(ask('en', 'ef_dora'), 'unknown voice')
  assert.equal(ask('es', 'af_heart'), 'unknown voice')
  assert.equal(ask('hi', 'xenia'), 'unknown voice')
  assert.equal(ask('pt-br', 'jf_alpha'), 'unknown voice')
  assert.equal(ask('pt', 'pf_dora'), 'bad lang')
  assert.equal(ask('de', 'af_heart'), 'bad lang')
})

test('the worker knows the same languages and says each pins voice in its own language', { skip }, () => {
  const script = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import speak_worker as w',
    'pairs = json.loads(sys.argv[2])',
    'print(json.dumps({"langs": list(w.LANGS), "map": [[l, v, w.kokoro_lang(v, l)] for l, v in pairs]}))',
  ].join('\n')
  const pairs = pins.LANGS.filter((l) => l !== 'ru').flatMap((l) => pins.VOICES[l].map((v) => [l, v.id]))
  const out = JSON.parse(cp.execFileSync(PYTHON, ['-I', '-B', '-c', script, path.join(__dirname, '..', 'worker'), JSON.stringify(pairs)]).toString())
  assert.deepEqual(out.langs, pins.LANGS)
  for (const [l, v, kl] of out.map) assert.ok(kl, `${v} is said as ${l}`)
})

test('a Spanish reply and a Hindi sample need only the English install; Russian still needs its own', { skip, timeout: 20000 }, async () => {
  const { rt, readPlayed } = oneWindow(tmp())
  try {
    await until(() => rt.state().worker === 'up', 'up')
    assert.equal((await rt.say({ id: 'es1', kind: 'reply', tabId: 't1', text: 'Hecho: las pruebas pasan.', lang: 'es', voice: 'em_alex' })).result, 'played')
    assert.equal((await rt.sample({ lang: 'hi' })).result, 'played')
    const r = await rt.say({ id: 'ru1', kind: 'reply', tabId: 't1', text: 'Готово.', lang: 'ru', voice: 'xenia' })
    assert.equal(r.result, 'failed')
    assert.match(r.reason || r.error || '', /Russian voices are not installed/)
    const played = readPlayed()
    assert.ok(played.some((p) => p.id === 'es1' && p.lang === 'es' && p.voice === 'em_alex'))
    assert.ok(played.some((p) => p.lang === 'hi' && p.voice === 'hf_alpha'))
  } finally {
    rt.close()
  }
})

// ---------- the app-wide backoff ----------

test('a window closing just after its worker started: the other takes over at once, with no backoff', { skip, timeout: 20000 }, async () => {
  const appDataDir = tmp()
  fakeInstalled(appDataDir)
  const store = sharedStore()
  const T2 = { ...T, earlyDeath: 60000, backoffMin: 3000 }
  const mk = () => {
    const ctx = makeCtx({ appDataDir, store })
    return { ctx, rt: createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: T2, playerExists: () => true }) }
  }
  const a = mk()
  await until(() => a.rt.state().worker === 'up', 'A up')
  const b = mk()
  try {
    await until(() => b.rt.state().worker === 'up', 'B connected to A\'s worker')
    const t0 = Date.now()
    a.rt.close() // well inside earlyDeath: a clean end all the same
    await until(() => b.ctx.processes.spawned.some((p) => !p.exited) && b.rt.state().worker === 'up', 'B runs its own worker')
    assert.ok(Date.now() - t0 < 2500, `took over after ${Date.now() - t0} ms`)
    const starts = JSON.parse(fs.readFileSync(path.join(inst.layout(appDataDir, KEY).run, 'starts.json'), 'utf8'))
    assert.equal(starts.length, 2)
    assert.equal(starts[0].clean, true)
  } finally {
    a.rt.close()
    b.rt.close()
  }
})

// ---------- Recent outlives a worker restart ----------

test('Recent outlives the window that ran the worker: the other window seeds the next worker, and never shows it empty', { skip, timeout: 20000 }, async () => {
  const appDataDir = tmp()
  fakeInstalled(appDataDir)
  const store = sharedStore()
  const shown = []
  const mk = (onRecent) => {
    const ctx = makeCtx({ appDataDir, store })
    return { ctx, rt: createRuntime(ctx, { onRecent }, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: T, playerExists: () => true }) }
  }
  const a = mk()
  await until(() => a.rt.state().worker === 'up', 'A up')
  const b = mk((list) => shown.push(list.map((r) => r.id)))
  try {
    await until(() => b.rt.state().worker === 'up', 'B up')
    assert.equal((await a.rt.say({ id: 'r1', kind: 'reply', tabId: 't1', text: 'Said before.', lang: 'en', voice: 'bm_george', speed: 1.2 })).result, 'played')
    await until(() => b.rt.recent().length === 1, 'B lists it')
    const from = shown.length // what B showed before the row came is not the point
    const pidBefore = b.rt.state().workerPid
    a.rt.close()
    await until(() => b.rt.state().worker === 'up' && b.rt.state().workerPid !== pidBefore, 'B runs a new worker')
    assert.deepEqual(b.rt.recent().map((r) => r.id), ['r1'])
    assert.ok(!('voice' in b.rt.recent()[0]), 'voice and speed stay inside')
    assert.ok(shown.slice(from).every((ids) => ids.length > 0), 'never shown empty: ' + JSON.stringify(shown))
    assert.equal((await b.rt.repeat('r1')).result, 'played', 'the new worker has the row')
  } finally {
    a.rt.close()
    b.rt.close()
  }
})

test('after a crash Repeat plays the row with its own voice and speed; Remove clears Recent', { skip, timeout: 20000 }, async () => {
  const { rt, ctx, readPlayed } = oneWindow(tmp())
  try {
    await until(() => rt.state().worker === 'up', 'up')
    assert.equal((await rt.say({ id: 'r1', kind: 'reply', tabId: 't1', text: 'Said before.', lang: 'en', voice: 'bm_george', speed: 1.2 })).result, 'played')
    await until(() => rt.recent().length === 1, 'listed')
    ctx.processes.spawned.find((p) => !p.exited).kill()
    await until(() => rt.state().worker !== 'up', 'down')
    assert.equal(rt.recent().length, 1, 'kept while the worker is gone')
    await until(() => rt.state().worker === 'up', 'up again', 15000)
    assert.equal((await rt.repeat('r1')).result, 'played')
    const again = readPlayed().filter((p) => p.id === 'r1')
    assert.deepEqual(again.map((p) => [p.voice, p.speed]), [['bm_george', 1.2], ['bm_george', 1.2]])
    assert.deepEqual(await rt.remove(), { ok: true })
    assert.deepEqual(rt.recent(), [])
  } finally {
    rt.close()
  }
})

test('a say waiting for the worker to start is dropped at its hello when another window stopped meanwhile', { skip, timeout: 20000 }, async () => {
  const { w, store, readPlayed, close } = windows(1)
  const rt = w[0].rt
  try {
    // Said while the worker starts: it waits in pending for the hello.
    const p = rt.say(reply('s1', 'Before the stop.', 't1'))
    // Another window's Stop or Pause all, before this worker said hello: the shared stamp only.
    await store.set('stoppedAt', Date.now() + 1)
    await until(() => rt.state().worker === 'up', 'connected')
    const r = await Promise.race([p, sleep(3000).then(() => ({ result: 'still waiting' }))])
    assert.equal(r.result, 'stopped')
    // One said after the stop still goes.
    await sleep(5)
    assert.equal((await rt.say(reply('s2', 'After the stop.', 't2'))).result, 'played')
    assert.deepEqual(readPlayed().map((x) => x.id), ['s2'])
  } finally {
    close()
  }
})

test('a worker of a newer protocol is never asked to go and is named in the state', { skip, timeout: 20000 }, async () => {
  const net = require('node:net')
  const appDataDir = tmp()
  const L = fakeInstalled(appDataDir)
  inst.prepareRun(L)
  const got = []
  const server = net.createServer((c) => {
    c.setEncoding('utf8')
    c.on('data', (d) => {
      for (const line of d.split('\n').filter(Boolean)) {
        const m = JSON.parse(line)
        got.push(m)
        if (m.op === 'hello') c.write(JSON.stringify({ op: 'hello', protocol: 4, pid: 1, voices: { en: true, ru: false } }) + '\n')
      }
    })
  })
  await new Promise((r) => server.listen(L.socket, r))
  const ctx = makeCtx({ appDataDir, store: sharedStore() })
  const rt = createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: T, playerExists: () => true })
  try {
    await until(() => got.some((m) => m.op === 'hello'), 'a hello')
    assert.equal(got.find((m) => m.op === 'hello').protocol, 3)
    await until(() => /newer Speak/.test(rt.state().error || ''), 'the state names it')
    assert.ok(!got.some((m) => m.op === 'quit'), 'a newer worker is never asked to go')
  } finally {
    rt.close()
    await new Promise((r) => server.close(r))
  }
})

/**
 * An older Speak's worker on the socket (a 0.1.2 window not reloaded yet, protocol 2). hellos and quits count what
 * it heard; gone() is it exiting: its connections cut and its socket file gone, as a quit worker leaves them.
 */
async function olderWorker(socket, { onQuit, pid = 101, dropFirst = false } = {}) {
  const net = require('node:net')
  const heard = { hellos: 0, quits: 0 }
  const conns = new Set()
  let n = 0
  const server = net.createServer((c) => {
    const first = n++ === 0
    conns.add(c)
    c.on('close', () => conns.delete(c))
    c.on('error', () => {})
    c.setEncoding('utf8')
    c.on('data', (d) => {
      for (const line of d.split('\n').filter(Boolean)) {
        const m = JSON.parse(line)
        if (m.op === 'hello') {
          heard.hellos++
          c.write(JSON.stringify({ op: 'hello', protocol: 2, pid, voices: { en: true, ru: false } }) + '\n')
          // dropFirst: the first connection goes before the host's quit can reach the worker.
          if (first && dropFirst) return c.destroy()
        }
        if (m.op === 'quit') {
          heard.quits++
          if (onQuit) onQuit()
        }
      }
    })
  })
  await new Promise((r) => server.listen(socket, r))
  let up = true
  const gone = () => {
    if (!up) return
    up = false
    server.close()
    for (const c of conns) c.destroy()
    fs.rmSync(socket, { force: true })
  }
  onCleanup(gone)
  return { heard, gone }
}

test('an older worker is asked to go; once it went, this window starts its own worker and speaks', { skip, timeout: 20000 }, async () => {
  const appDataDir = tmp()
  const L = fakeInstalled(appDataDir)
  inst.prepareRun(L)
  const old = await olderWorker(L.socket, { onQuit: () => old.gone() })
  const ctx = makeCtx({ appDataDir, store: sharedStore() })
  const rt = createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: T, playerExists: () => true })
  try {
    await until(() => old.heard.quits === 1, 'the older worker asked to go')
    await until(() => rt.state().worker === 'up', 'this window\'s worker up')
    const mine = ctx.processes.spawned.find((p) => !p.exited)
    assert.ok(mine, 'a worker of this window runs')
    assert.equal(rt.state().workerPid, mine.pid)
    assert.equal(rt.state().phase, 'ready')
    assert.equal((await rt.say(reply('r', 'Taken over.'))).result, 'played')
    assert.equal(old.heard.quits, 1)
  } finally {
    rt.close()
  }
})

test('an older worker whose first connection dropped before the quit reached it is asked again, and this window takes over', { skip, timeout: 20000 }, async () => {
  const appDataDir = tmp()
  const L = fakeInstalled(appDataDir)
  inst.prepareRun(L)
  const old = await olderWorker(L.socket, { dropFirst: true, onQuit: () => old.gone() })
  const ctx = makeCtx({ appDataDir, store: sharedStore() })
  const rt = createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: T, playerExists: () => true })
  try {
    await until(() => old.heard.hellos >= 2, 'a second connection to the same older worker')
    await until(() => old.heard.quits === 1, 'the quit reached it this time')
    await until(() => rt.state().worker === 'up', "this window's worker up")
    assert.equal(rt.state().phase, 'ready')
    assert.equal((await rt.say(reply('r', 'Taken over.'))).result, 'played')
  } finally {
    rt.close()
  }
})

test('an older worker back after its quit is not fought: one quit, a clear status, and this window takes over when it goes', { skip, timeout: 20000 }, async () => {
  // A staggered reload: this window quit the older worker, then the still-open 0.1.2 window's host won the socket again
  // and started another. Quitting that one too could go on for good, with nothing said in either window.
  const appDataDir = tmp()
  const L = fakeInstalled(appDataDir)
  inst.prepareRun(L)
  let second = null
  const first = await olderWorker(L.socket, {
    onQuit: () => {
      first.gone()
      second = olderWorker(L.socket, { pid: 102 }) // at once: the old window's host is quicker than this one's takeover
    },
  })
  const ctx = makeCtx({ appDataDir, store: sharedStore() })
  const rt = createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: T, playerExists: () => true })
  try {
    await until(() => first.heard.quits === 1, 'the first older worker asked to go')
    await until(() => second, 'the second older worker')
    const back = await second
    await until(() => back.heard.hellos >= 1, 'this window connected to the second one')
    await sleep(800) // eight polls
    assert.equal(back.heard.quits, 0, 'the second older worker is never asked to go')
    assert.equal(rt.state().phase, 'error')
    assert.match(rt.state().error, /an older Speak window is open: reload it/)
    assert.equal(ctx.processes.spawned.length, 0, 'no worker of this window meanwhile')
    // The old window reloaded: its worker goes, and this window takes over.
    back.gone()
    await until(() => rt.state().worker === 'up', 'this window\'s worker up')
    assert.equal(rt.state().phase, 'ready')
    assert.equal(rt.state().error, undefined)
    assert.equal((await rt.say(reply('r', 'Taken over.'))).result, 'played')
  } finally {
    rt.close()
  }
})

test('Russian installed while the English-only worker is up: Russian is not live until the worker with Russian is, and nothing waits', { skip, timeout: 20000 }, async () => {
  // A Russian say then is refused at once (the host reads it in English, as when Russian is missing), never held for a
  // worker that may not come: a held say raced Stop, newer replies of its tab and a crash's requeue.
  const appDataDir = tmp()
  fakeInstalled(appDataDir)
  const played = path.join(tmp(), 'played.jsonl')
  const ctx = makeCtx({ appDataDir, store: sharedStore() })
  let rt = null
  let said = null
  let then = null
  rt = createRuntime(
    ctx,
    {
      // The first state that says Russian is installed: the poll just asked the English-only worker to go, and it is
      // still up.
      onState: (st) => {
        if (said || !rt || !st.voices.ru) return
        then = { worker: st.worker, live: st.liveVoices, at: Date.now() }
        said = rt.say({ id: 'ru1', kind: 'reply', tabId: 't1', text: 'Готово.', lang: 'ru', voice: 'xenia', speed: 1 })
      },
    },
    { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01', '--fake-log', played], timings: T, playerExists: () => true }
  )
  try {
    await until(() => rt.state().worker === 'up', 'the English-only worker up')
    assert.deepEqual(rt.state().liveVoices, { en: true, ru: false })
    const englishOnly = rt.state().workerPid
    fakeInstalled(appDataDir, true)
    await until(() => said, 'the Russian say')
    assert.deepEqual([then.worker, then.live], ['up', { en: true, ru: false }])
    assert.deepEqual(await said, { result: 'failed', reason: 'the Russian voices are not running yet' })
    assert.ok(Date.now() - then.at < 1000, 'refused at once, never held')
    await until(() => rt.state().liveVoices.ru === true, 'the worker with Russian up')
    assert.notEqual(rt.state().workerPid, englishOnly)
    assert.deepEqual(await rt.say({ id: 'ru2', kind: 'reply', tabId: 't1', text: 'Готово.', lang: 'ru', voice: 'xenia', speed: 1 }), { result: 'played' })
    const lines = fs.readFileSync(played, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(lines.map((p) => [p.id, p.lang]), [['ru2', 'ru']])
  } finally {
    rt.close()
  }
})

test('a Repeat clicked while the worker restarts is stopped by a Stop meanwhile, and never plays', { skip, timeout: 20000 }, async () => {
  const { rt, ctx, readPlayed } = oneWindow(tmp())
  try {
    await until(() => rt.state().worker === 'up', 'up')
    assert.equal((await rt.say(reply('r1', 'Said before.'))).result, 'played')
    await until(() => rt.recent().length === 1, 'listed')
    ctx.processes.spawned.find((p) => !p.exited).kill()
    await until(() => rt.state().worker !== 'up', 'down')
    const again = rt.repeat('r1')
    rt.stop({})
    await until(() => rt.state().worker === 'up', 'up again', 15000)
    assert.equal((await again).result, 'stopped')
    await sleep(200)
    assert.deepEqual(readPlayed().map((p) => p.id), ['r1'], 'said once, before the restart')
  } finally {
    rt.close()
  }
})
