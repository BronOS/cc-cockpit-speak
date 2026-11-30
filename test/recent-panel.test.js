'use strict'
// The Recent panel through the host: labels on each say, the runtime's list and playing events forwarded to the
// panel in every window, Repeat and Stop checked against what the runtime listed, Pause all in the panel's header,
// server mode, and the texts kept in memory only.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createSpeak } = require('../host')
const SET = require('../lib/settings')
const { fakeCtx, settle, until } = require('./helpers/fake-ctx')
const { stubRuntime } = require('./helpers/stub-runtime')
const { processes } = require('./helpers/processes')

const T = { timeout: 10000 }
const FAKE = path.join(__dirname, 'fixtures', 'fake-claude')
const VOICES = { en: [{ id: 'af_heart', label: 'Heart (US, female)' }], ru: [{ id: 'xenia', label: 'Xenia (female)' }] }
const tab = (tabId, extra = {}) => ({ tabId, status: 'waiting', toggles: ['speak'], ...extra })
const reply = (tabId, text) => ({ tabId, sessionId: 's-' + tabId, toggle: 'speak', text, truncated: false })

function windowOf(rt, { ctx = {}, procs, spawned = [] } = {}) {
  const f = fakeCtx({ sessions: [tab('a', { name: 'speak-team' })], ...ctx })
  const spawn = procs ? (argv, o) => (spawned.push(argv), procs.spawn(argv, o)) : undefined
  const speak = createSpeak(f.ctx, {
    createRuntime: rt.createRuntime,
    createAnnouncer: () => ({ dispose() {} }),
    voices: VOICES,
    ...(spawn ? { spawn, translatorOptions: { bin: FAKE } } : {}),
  })
  return { f, speak, spawned }
}

test('a reply names its project and tab; an announcement is its sentence', T, async () => {
  const rt = stubRuntime()
  const w = windowOf(rt)
  try {
    await settle()
    w.f.reply(reply('a', 'All done.'))
    w.speak.sayAnnouncement({ key: 'cal:1', kind: 'calendar', text: 'Standup in 2 minutes.' })
    await until(() => rt.says().length === 2)
    const byKind = Object.fromEntries(rt.says().map((s) => [s.kind, s.label]))
    assert.equal(byKind.reply, 'Reply · cc-cockpit / speak-team')
    assert.equal(byKind.calendar, 'Standup in 2 minutes.')
  } finally {
    w.speak.dispose()
  }
})

test("a reply's label takes the project's name from the app when known, the folder's name otherwise", T, async () => {
  const rt = stubRuntime()
  const w = windowOf(rt, { ctx: { allTabs: [{ tabId: 'a', own: true, project: { name: 'Cockpit (main)' }, status: 'waiting' }] } })
  try {
    await settle()
    w.f.reply(reply('a', 'One.'))
    await until(() => rt.says().length === 1)
    assert.equal(rt.says()[0].label, 'Reply · Cockpit (main) / speak-team')
    w.f.allSessions([])
    w.f.reply(reply('a', 'Two.'))
    await until(() => rt.says().length === 2)
    assert.equal(rt.says()[1].label, 'Reply · cc-cockpit / speak-team', 'the folder name when the app names none')
  } finally {
    w.speak.dispose()
  }
})

test('Autopilot picking up a task is said with its tab; its row has Go to tab; one without a tab is dropped', T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt, { ctx: { sessions: [tab('a'), tab('ap1', { title: 'deploy' })] } })
  try {
    await settle()
    w.speak.sayAnnouncement({ key: 'ap:run1', kind: 'autopilot', text: 'Autopilot is on it: Deploy failed on www.', tabId: 'ap1' })
    w.speak.sayAnnouncement({ key: 'ap:run2', kind: 'autopilot', text: 'Autopilot is on it: no tab.' })
    w.speak.sayAnnouncement({ key: 'ap:run3', kind: 'autopilot', text: 'x', tabId: 'y'.repeat(101) })
    await until(() => rt.says().length === 1)
    await settle(20)
    assert.equal(rt.says().length, 1)
    const say = rt.says()[0]
    assert.deepEqual([say.kind, say.key, say.tabId, say.label], ['autopilot', 'ap:run1', 'ap1', 'Autopilot is on it: Deploy failed on www.'])
    const row = w.f.panelState().recent[0]
    assert.deepEqual([row.kind, row.tabId, row.tab], ['autopilot', 'ap1', 'open'])
    w.f.panel({ type: 'goto', id: row.id })
    await until(() => w.f.focusCalls.length === 1)
    assert.deepEqual(w.f.focusCalls, ['ap1'])
    // an Inbox item or a meeting never carries a tab, even if handed one
    w.speak.sayAnnouncement({ key: 'inbox:9', kind: 'inbox', text: 'Mail from Anna.', tabId: 'ap1' })
    await until(() => rt.says().length === 2)
    assert.equal(rt.says()[1].tabId, undefined)
    assert.equal(w.f.panelState().recent[0].tab, null)
  } finally {
    w.speak.dispose()
  }
})

test("the announcer's view carries the Autopilot switch; switched off it reads false", T, async () => {
  const rt = stubRuntime()
  let opts = null
  const f = fakeCtx({ sessions: [tab('a')] })
  await f.ctx.appStorage.set(SET.KEY, { ...SET.defaults(), autopilot: { on: false } })
  const speak = createSpeak(f.ctx, { createRuntime: rt.createRuntime, createAnnouncer: (ctx, o) => ((opts = o), { dispose() {} }), voices: VOICES })
  try {
    await until(() => opts && opts.settings().autopilot.on === false)
    assert.deepEqual(opts.settings().autopilot, { on: false })
  } finally {
    speak.dispose()
  }
})

test('a reply, a mail and a meeting said in two windows show in both panels, newest first', T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const one = windowOf(rt)
  const two = windowOf(rt, { ctx: { projectDir: '/work/clarip', sessions: [tab('b', { title: 'www' })] } })
  try {
    await settle()
    one.f.reply(reply('a', 'The build has started.'))
    await until(() => rt.says().length === 1)
    two.speak.sayAnnouncement({ key: 'inbox:1', kind: 'inbox', text: 'Mail from Anna Petrova: the contract is signed.' })
    await until(() => rt.says().length === 2)
    two.f.reply(reply('b', 'The migration is ready.'))
    await until(() => rt.says().length === 3)
    one.speak.sayAnnouncement({ key: 'cal:1', kind: 'calendar', text: 'Standup in 2 minutes.' })
    await until(() => rt.says().length === 4)
    const want = ['Standup in 2 minutes.', 'Reply · clarip / www', 'Mail from Anna Petrova: the contract is signed.', 'Reply · cc-cockpit / speak-team']
    for (const w of [one, two]) {
      const st = w.f.panelState()
      assert.deepEqual(st.recent.map((x) => x.label), want)
      assert.deepEqual(st.recent.map((x) => x.kind), ['calendar', 'reply', 'inbox', 'reply'])
    }
  } finally {
    one.speak.dispose()
    two.speak.dispose()
  }
})

test('a panel that connects later gets the list the runtime already has, answered to its own view', T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const one = windowOf(rt)
  try {
    await settle()
    one.f.reply(reply('a', 'First.'))
    await until(() => rt.says().length === 1)
    const two = windowOf(rt)
    await settle()
    two.f.panel({ type: 'ready' }, 'web:3')
    await until(() => two.f.panelPosts.some((p) => p.view === 'web:3'))
    const answer = two.f.panelPosts.find((p) => p.view === 'web:3').m
    assert.equal(answer.type, 'state')
    assert.equal(answer.recent.length, 1)
    assert.equal(answer.recent[0].text, 'First.')
    two.speak.dispose()
  } finally {
    one.speak.dispose()
  }
})

test('Repeat on a translated reply asks the runtime to repeat it: no new claude run', T, async () => {
  const rt = stubRuntime({ voices: { en: true, ru: true } }, { keepRecent: true })
  const procs = processes({ FAKE_CLAUDE_MODE: 'ok' })
  const w = windowOf(rt, { procs })
  try {
    await w.f.ctx.appStorage.set(SET.KEY, { ...SET.defaults(), translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    await settle()
    w.f.reply(reply('a', 'The build has started.'))
    await until(() => rt.says().length === 1)
    const runs = () => w.spawned.filter((a) => a.includes('-p')).length
    assert.equal(runs(), 1)
    assert.equal(rt.says()[0].lang, 'ru')
    const id = w.f.panelState().recent[0].id
    w.f.panel({ type: 'repeat', id })
    await until(() => w.f.panelPosts.some((p) => p.m.type === 'repeated'))
    assert.deepEqual(rt.repeats(), [id])
    assert.equal(runs(), 1, 'a repeat runs no claude')
    assert.equal(rt.says().length, 1, 'and is not a new say')
  } finally {
    w.speak.dispose()
    procs.killAll()
  }
})

test('Repeat and Stop take only an id the runtime listed or is playing', T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt)
  try {
    await settle()
    w.f.reply(reply('a', 'Hello.'))
    await until(() => rt.says().length === 1)
    for (const m of [{ type: 'repeat', id: 'nope' }, { type: 'repeat' }, { type: 'repeat', id: 7 }, { type: 'stop', id: 'nope' }, { type: 'stop', id: { $: 1 } }, 'repeat', null, { type: 'evil' }]) {
      w.f.panel(m)
    }
    await settle(20)
    assert.deepEqual(rt.repeats(), [])
    assert.deepEqual(rt.stops(), [])
    assert.equal(w.f.panelPosts.filter((p) => p.m.type === 'refused').length, 8)
  } finally {
    w.speak.dispose()
  }
})

test("Stop on the card stops that item only, even when it plays from another window's tab", T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt)
  try {
    await settle()
    const states = () => w.f.panelPosts.filter((p) => p.m.type === 'state').length
    const before = states()
    rt.playing({ id: 'p1', tabId: 'elsewhere', playing: true, piece: 2, pieces: 5, leftMs: 30000 })
    let now = w.f.panelNow()
    assert.equal(now.id, 'p1')
    assert.equal(now.piece, 2)
    assert.equal(now.label, '', 'not listed yet: the card waits for the list')
    assert.deepEqual(w.f.busy, [], 'no pulse for a tab of another window')
    rt.playing({ id: 'p1', tabId: 'elsewhere', playing: true, piece: 3, pieces: 5, leftMs: 20000 })
    assert.equal(states(), before, 'progress sends the card only, not the whole list')
    rt.emitRecent([{ id: 'p1', kind: 'inbox', label: 'Mail from Anna.', text: 'Mail from Anna.', lang: 'en', at: 1 }])
    assert.equal(w.f.panelState().now.label, 'Mail from Anna.')
    w.f.panel({ type: 'stop', id: 'p1' })
    await settle()
    assert.deepEqual(rt.stops(), [{ id: 'p1' }])
    rt.playing({ id: 'p1', playing: false })
    assert.equal(w.f.panelNow(), null)
  } finally {
    w.speak.dispose()
  }
})

test('a window opened mid-item shows what is playing from the runtime state', T, async () => {
  const rt = stubRuntime({ playing: { id: 'p9', tabId: 'x', piece: 2, pieces: 4, leftMs: 8000 } })
  rt.emitRecent([{ id: 'p9', kind: 'calendar', label: 'Standup in 2 minutes.', text: 'Standup in 2 minutes.', lang: 'en', at: 1 }])
  const w = windowOf(rt)
  try {
    w.f.panel({ type: 'ready' })
    await until(() => w.f.panelPosts.some((p) => p.view === 'desktop'))
    const now = w.f.panelPosts.find((p) => p.view === 'desktop').m.now
    assert.deepEqual([now.id, now.piece, now.pieces, now.label], ['p9', 2, 4, 'Standup in 2 minutes.'])
  } finally {
    w.speak.dispose()
  }
})

test('the card goes when the worker or the voices go, with no playing: false', T, async () => {
  const rt = stubRuntime()
  const w = windowOf(rt)
  try {
    await settle()
    rt.playing({ id: 'p1', playing: true, piece: 1, pieces: 3, leftMs: 9000 })
    assert.equal(w.f.panelNow().id, 'p1')
    rt.setState({ worker: 'starting' })
    assert.equal(w.f.panelNow(), null, 'a worker being restarted plays nothing')
    rt.setState({ worker: 'up' })
    rt.playing({ id: 'p2', playing: true })
    rt.setState({ phase: 'error', error: 'the worker failed' })
    assert.equal(w.f.panelNow(), null)
  } finally {
    w.speak.dispose()
  }
})

test('install progress reaches the panel only when what it shows changes (whole percent, step)', T, async () => {
  const rt = stubRuntime({ phase: 'missing', voices: { en: false, ru: false } })
  const w = windowOf(rt)
  try {
    await settle()
    const states = () => w.f.panelPosts.filter((p) => p.m.type === 'state').length
    const n = states()
    const inst = (step, done) => rt.setState({ phase: 'installing', installing: { lang: 'en', step, done, total: 1000 } })
    inst('Kokoro model', 100)
    inst('Kokoro model', 101)
    inst('Kokoro model', 104)
    assert.equal(states(), n + 1)
    inst('Kokoro model', 120)
    inst('Check', 0)
    assert.equal(states(), n + 3)
  } finally {
    w.speak.dispose()
  }
})

test("Pause all in the panel's header pauses everything and the icon turns to Resume", T, async () => {
  const rt = stubRuntime()
  const w = windowOf(rt)
  try {
    await settle()
    assert.equal(w.f.headers.at(-1).h.actions[0].icon, 'icons/pause.svg')
    w.f.panelAction('pause')
    await until(() => w.f.headers.length === 2)
    assert.equal((await w.f.ctx.appStorage.get(SET.KEY)).paused, true)
    assert.deepEqual(rt.stops(), [{}])
    assert.equal(w.f.headers.at(-1).h.actions[0].icon, 'icons/play.svg')
    assert.equal(w.f.headers.at(-1).h.meta, 'paused')
    assert.equal(w.f.panelState().paused, true)
    w.f.panelAction('pause')
    await until(() => w.f.headers.length === 3)
    assert.equal((await w.f.ctx.appStorage.get(SET.KEY)).paused, false)
    w.f.panelAction('other')
    await settle()
    assert.equal(w.f.headers.length, 3)
  } finally {
    w.speak.dispose()
  }
})

test("a view that is not the owner's gets nothing and moves nothing", T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt)
  try {
    await settle()
    w.f.reply(reply('a', 'Hello.'))
    await until(() => rt.says().length === 1)
    const id = w.f.panelState().recent[0].id
    const viewed = () => w.f.panelPosts.filter((p) => p.view === 'web:9').length
    for (const access of ['read', 'write', undefined]) {
      const from = { view: 'web:9', access }
      for (const m of [{ type: 'ready' }, { type: 'repeat', id }, { type: 'stop', id }]) w.f.panelFrom(m, from)
      w.f.panelActionFrom('pause', from)
    }
    await settle(20)
    assert.equal(viewed(), 0, 'nothing posted to that view')
    assert.deepEqual(rt.repeats(), [])
    assert.deepEqual(rt.stops(), [])
    const saved = await w.f.ctx.appStorage.get(SET.KEY)
    assert.ok(!saved || saved.paused !== true, 'Pause all was not set')
  } finally {
    w.speak.dispose()
  }
})

test('the manifest shows Speak to no guest', T, () => {
  const m = require('../plugin.json')
  assert.equal(m.guests, undefined)
  assert.doesNotMatch(JSON.stringify(m), /guest/i)
})

test('server mode: the panel says Speak works in the desktop app only, and nothing starts', T, async () => {
  const rt = stubRuntime()
  const w = windowOf(rt, { ctx: { serverMode: true } })
  try {
    w.f.panel({ type: 'ready' })
    await until(() => w.f.panelPosts.length > 0)
    const st = w.f.panelPosts[0].m
    assert.equal(st.serverMode, true)
    assert.match(st.unavailable, /desktop app only/)
    w.f.panel({ type: 'repeat', id: 'x' })
    await settle()
    assert.equal(w.f.panelPosts.at(-1).m.type, 'refused')
    assert.deepEqual(rt.calls, [])
    assert.deepEqual(w.f.headers, [])
  } finally {
    w.speak.dispose()
  }
})

test('the runtime list is checked: at most 20, hidden characters dropped, bad items skipped', T, async () => {
  const rt = stubRuntime()
  const w = windowOf(rt)
  try {
    await settle()
    const many = Array.from({ length: 25 }, (_, i) => ({ id: 'i' + i, kind: 'inbox', label: 'Mail ' + i + '\u{202E}x', text: 't', lang: 'en', at: i }))
    rt.emitRecent([{ id: 'bad', kind: 'weird', text: 't' }, ...many])
    const st = w.f.panelState()
    assert.equal(st.recent.length, 20)
    assert.equal(st.recent[0].label, 'Mail 0x')
  } finally {
    w.speak.dispose()
  }
})

function filesUnder(dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...filesUnder(p))
    else out.push(p)
  }
  return out
}

test('what was said stays in memory: not in the log, appStorage, ccc speak status or a file', T, async () => {
  const MARK = 'Quokka-Marker-7319'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speak-recent-'))
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt, { ctx: { appDataDir: dir } })
  try {
    await settle()
    w.f.reply(reply('a', 'The ' + MARK + ' is done.'))
    w.speak.sayAnnouncement({ key: 'inbox:m', kind: 'inbox', text: 'Mail from ' + MARK + '.' })
    await until(() => rt.says().length === 2)
    rt.sayResults.push({ result: 'failed', reason: 'the player failed' })
    w.f.reply(reply('a', 'Again ' + MARK + '.'))
    await until(() => rt.says().length === 3)
    await settle(10)
    const id = w.f.panelState().recent[0].id
    w.f.panel({ type: 'repeat', id })
    await until(() => rt.repeats().length === 1)
    assert.ok(JSON.stringify(w.f.panelState()).includes(MARK), 'the panel shows it (memory)')
    const status = (await w.f.ccc([])).stdout + (await w.f.ccc(['status', '--json'])).stdout
    const where = {
      log: JSON.stringify(w.f.logs),
      appStorage: JSON.stringify([...w.f.store]),
      status,
      files: filesUnder(dir).map((p) => fs.readFileSync(p, 'utf8')).join('\n'),
    }
    for (const [k, v] of Object.entries(where)) assert.ok(!v.includes(MARK), 'the text reached ' + k)
  } finally {
    w.speak.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

for (const mode of ['ok', 'fail']) {
  test('with translation on (claude ' + mode + '), what was said still stays out of the log, appStorage, status and files', T, async () => {
    const MARK = 'Wombat-Marker-' + mode
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speak-recent-'))
    const rt = stubRuntime({ voices: { en: true, ru: true } }, { keepRecent: true })
    const procs = processes({ FAKE_CLAUDE_MODE: mode })
    const w = windowOf(rt, { ctx: { appDataDir: dir }, procs })
    try {
      await w.f.ctx.appStorage.set(SET.KEY, { ...SET.defaults(), translate: { to: 'ru', model: 'haiku', effort: 'default' } })
      await settle()
      w.f.reply(reply('a', 'The ' + MARK + ' is done.'))
      await until(() => rt.says().length === 1)
      assert.equal(rt.says()[0].lang, mode === 'ok' ? 'ru' : 'en')
      assert.equal(w.spawned.filter((a) => a.includes('-p')).length, 1)
      if (mode === 'fail') assert.ok(w.speak.last.error, 'the failure is in the status')
      const status = (await w.f.ccc([])).stdout + (await w.f.ccc(['status', '--json'])).stdout
      const where = {
        log: JSON.stringify(w.f.logs),
        appStorage: JSON.stringify([...w.f.store]),
        status,
        files: filesUnder(dir).map((p) => fs.readFileSync(p, 'utf8')).join('\n'),
      }
      for (const [k, v] of Object.entries(where)) assert.ok(!v.includes(MARK), 'the text reached ' + k)
    } finally {
      w.speak.dispose()
      procs.killAll()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('each translation logs a start and an end line with the result and ms, never the text; a Repeat logs none', T, async () => {
  for (const mode of ['ok', 'fail']) {
    const MARK = 'Platypus-Marker-' + mode
    const rt = stubRuntime({ voices: { en: true, ru: true } }, { keepRecent: true })
    const procs = processes({ FAKE_CLAUDE_MODE: mode })
    const w = windowOf(rt, { procs })
    try {
      await w.f.ctx.appStorage.set(SET.KEY, { ...SET.defaults(), translate: { to: 'ru', model: 'haiku', effort: 'default' } })
      await settle()
      w.f.reply(reply('a', 'The ' + MARK + ' is done.'))
      await until(() => rt.says().length === 1)
      const lines = () => w.f.logs.filter((l) => /translation #\d+ (start|end)/.test(l[1])).map((l) => l[1])
      const got = lines()
      assert.equal(got.length, 2, got.join('\n'))
      assert.match(got[0], /^speak: translation #1 start: reply, haiku\/default, \d+ chars$/)
      // A reply's end line has its piece count and the time to its first sentence (none when it failed before one).
      const first = mode === 'ok' ? '\\d+ ms' : 'none'
      assert.match(got[1], new RegExp('^speak: translation #1 end: ' + (mode === 'ok' ? 'ok' : 'failed') + ', \\d+ ms, 1 piece, first sentence ' + first + '$'))
      assert.ok(!JSON.stringify(w.f.logs).includes(MARK), 'the text is never logged')
      w.f.panel({ type: 'repeat', id: w.f.panelState().recent[0].id })
      await until(() => rt.repeats().length === 1)
      await settle(10)
      assert.equal(lines().length, 2, 'a Repeat translates nothing and logs no translation')
    } finally {
      w.speak.dispose()
      procs.killAll()
    }
  }
})

test("Go to tab focuses the reply's own tab, from the runtime's record, and the reading goes on", T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt)
  try {
    await settle()
    w.f.reply(reply('a', 'Hello.'))
    await until(() => rt.says().length === 1)
    const item = w.f.panelState().recent[0]
    assert.equal(item.tab, 'open')
    w.f.panel({ type: 'goto', id: item.id })
    await until(() => w.f.focusCalls.length === 1)
    assert.deepEqual(w.f.focusCalls, ['a'])
    await settle()
    assert.deepEqual(rt.stops(), [], 'going to the tab does not stop the reading')
    assert.equal(w.f.panelPosts.filter((p) => p.m.type === 'refused').length, 0)
    // the card's item too, playing from a tab of another window
    w.f.allSessions([{ tabId: 'a', own: true, project: { name: 'cc-cockpit' }, status: 'waiting' }, { tabId: 'far', own: false, project: { name: 'clarip' }, status: 'waiting' }])
    rt.playing({ id: 'p1', tabId: 'far', playing: true })
    assert.equal(w.f.panelNow().tab, 'open')
    w.f.panel({ type: 'goto', id: 'p1' })
    await until(() => w.f.focusCalls.length === 2)
    assert.equal(w.f.focusCalls[1], 'far')
  } finally {
    w.speak.dispose()
  }
})

test('Go to tab takes only an id the runtime listed, never a tab from the page; announcements have none', T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt)
  try {
    await settle()
    w.speak.sayAnnouncement({ key: 'cal:1', kind: 'calendar', text: 'Standup in 2 minutes.' })
    await until(() => rt.says().length === 1)
    const ann = w.f.panelState().recent[0]
    assert.equal(ann.tab, null, 'no button on an announcement')
    for (const m of [{ type: 'goto', tabId: 'a' }, { type: 'goto', id: 'nope', tabId: 'a' }, { type: 'goto', id: ann.id }, { type: 'goto', id: 5 }]) w.f.panel(m)
    w.f.panelFrom({ type: 'goto', id: ann.id }, { view: 'web:2', access: 'write' })
    await settle(20)
    assert.deepEqual(w.f.focusCalls, [])
    assert.equal(w.f.panelPosts.filter((p) => p.m.type === 'refused').length, 4)
  } finally {
    w.speak.dispose()
  }
})

test('a reply whose tab is gone shows Go to tab disabled: closed in any window, or found gone by a focus', T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt, { ctx: { sessions: [tab('a'), tab('b')] } })
  try {
    await settle()
    w.f.reply(reply('a', 'One.'))
    await until(() => rt.says().length === 1)
    w.f.reply(reply('b', 'Two.'))
    await until(() => rt.says().length === 2)
    const tabOf = (tabId) => w.f.panelState().recent.find((x) => x.tabId === tabId).tab
    assert.equal(tabOf('a'), 'open')
    w.f.allSessions([{ tabId: 'b', own: true, project: { name: 'cc-cockpit' }, status: 'waiting' }])
    assert.equal(tabOf('a'), 'closed', 'tab a closed: the list of every window no longer has it')
    assert.equal(tabOf('b'), 'open')
    // gone between two list events: the focus answers false
    w.f.setAllQuietly([])
    w.f.panel({ type: 'goto', id: w.f.panelState().recent.find((x) => x.tabId === 'b').id })
    await until(() => w.f.panelPosts.some((p) => p.m.type === 'refused'))
    assert.match(w.f.panelPosts.find((p) => p.m.type === 'refused').m.reason, /This tab is closed/)
    assert.equal(tabOf('b'), 'closed')
  } finally {
    w.speak.dispose()
  }
})

test('an app without sessions.focus shows no Go to tab and refuses one', T, async () => {
  const rt = stubRuntime({}, { keepRecent: true })
  const w = windowOf(rt, { ctx: { noFocus: true } })
  try {
    await settle()
    w.f.reply(reply('a', 'Hello.'))
    await until(() => rt.says().length === 1)
    const item = w.f.panelState().recent[0]
    assert.equal(item.tab, null)
    w.f.panel({ type: 'goto', id: item.id })
    await until(() => w.f.panelPosts.some((p) => p.m.type === 'refused'))
  } finally {
    w.speak.dispose()
  }
})
