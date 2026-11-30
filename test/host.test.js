'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createSpeak, unavailableReason } = require('../host')
const SET = require('../lib/settings')
const { fakeCtx, settle, until } = require('./helpers/fake-ctx')
const { cyr } = require('./fixtures/cyr')
const { stubRuntime } = require('./helpers/stub-runtime')
const { processes } = require('./helpers/processes')

const T = { timeout: 10000 }
const FAKE = path.join(__dirname, 'fixtures', 'fake-claude')
const VOICES = { en: [{ id: 'af_heart', label: 'Heart (US, female)' }, { id: 'bm_george', label: 'George (British, male)' }], ru: [{ id: 'xenia', label: 'Xenia (female)' }, { id: 'aidar', label: 'Aidar (male)' }], es: [{ id: 'ef_dora', label: 'Dora (female)' }, { id: 'em_alex', label: 'Alex (male)' }] }
const waiting = (tabId, on = true) => ({ tabId, status: 'waiting', toggles: on ? ['speak'] : [] })
const working = (tabId, on = true) => ({ tabId, status: 'working', toggles: on ? ['speak'] : [] })

function setup({ runtime = {}, ctx: ctxOpts = {}, env, translatorOptions, pieceOptions, createAnnouncer, sessions } = {}) {
  const f = fakeCtx({ sessions: sessions || [waiting('a'), waiting('b')], ...ctxOpts })
  const rt = stubRuntime(runtime)
  const procs = processes({ FAKE_CLAUDE_MODE: 'ok', ...(env || {}) })
  const spawned = []
  const children = [] // { argv, pid } of every process, for the kill checks
  const spawn = (argv, o) => {
    spawned.push(argv)
    const c = procs.spawn(argv, o)
    children.push({ argv, pid: c.pid })
    return c
  }
  const speak = createSpeak(f.ctx, {
    createRuntime: rt.createRuntime,
    createAnnouncer: createAnnouncer || (() => ({ dispose() {} })),
    voices: VOICES,
    spawn,
    translatorOptions: { bin: FAKE, ...(translatorOptions || {}) },
    ...(pieceOptions ? { pieceOptions } : {}),
  })
  const done = () => (speak.dispose(), procs.killAll())
  return { f, rt, speak, spawned, children, done }
}

const reply = (tabId, text, extra = {}) => ({ tabId, sessionId: 's-' + tabId, toggle: 'speak', text, truncated: false, ...extra })
async function saveSettings(f, patch) {
  await f.ctx.appStorage.set(SET.KEY, { ...SET.defaults(), ...patch })
}

test('a reply from a tab with Speak on is cleaned and said in English, with the tab and its stamp', T, async () => {
  const s = setup()
  try {
    await settle()
    s.f.reply(reply('a', 'Done. See `src/cli/args.ts:456`.'))
    await until(() => s.rt.says().length === 1)
    const say = s.rt.says()[0]
    assert.equal(say.kind, 'reply')
    assert.equal(say.tabId, 'a')
    assert.equal(say.text, 'Done. See args.')
    assert.equal(say.lang, 'en')
    assert.equal(say.voice, 'af_heart')
    assert.equal(say.speed, 1.05)
    assert.equal(typeof say.stamp, 'number')
    assert.equal(typeof say.id, 'string')
    assert.equal(s.spawned.length, 0, 'translation is off by default: no claude run')
  } finally {
    s.done()
  }
})

test('nothing is said without a reply event; another toggle or garbage says nothing and never throws', T, async () => {
  const s = setup()
  try {
    await settle()
    s.f.sessions([waiting('a'), waiting('b')])
    s.f.reply({ ...reply('a', 'Hi.'), toggle: 'other' })
    s.f.reply(null)
    s.f.reply('not json')
    s.f.reply({ tabId: 3, toggle: 'speak', text: 'x' })
    s.f.reply({ tabId: 'a', toggle: 'speak', text: null })
    await settle(20)
    assert.equal(s.rt.says().length, 0)
  } finally {
    s.done()
  }
})

test('an empty or code-only reply says nothing but its note', T, async () => {
  const s = setup()
  try {
    s.f.reply(reply('a', '   '))
    await settle(20)
    assert.equal(s.rt.says().length, 0)
  } finally {
    s.done()
  }
})

test('a turn start stops only its own tab\'s reading', T, async () => {
  const s = setup()
  try {
    await settle()
    s.f.sessions([waiting('a'), waiting('b')])
    s.f.sessions([working('a'), waiting('b')])
    assert.deepEqual(s.rt.stops(), [{ tabId: 'a' }])
  } finally {
    s.done()
  }
})

test('a reply whose translation is still running when the next turn starts is never said, and claude is killed', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'hang' } })
  try {
    await saveSettings(s.f, { translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    await settle()
    s.f.sessions([waiting('a')])
    s.f.reply(reply('a', 'A long answer.'))
    await until(() => s.spawned.length === 2)
    s.f.sessions([working('a')])
    await settle(30)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(s.rt.says().length, 0)
  } finally {
    s.done()
  }
})

test('a newer reply in the same tab replaces the one still being translated', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    await saveSettings(s.f, { translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    s.f.reply(reply('a', 'First.'))
    s.f.reply(reply('a', 'Second.'))
    await until(() => s.rt.says().length >= 1)
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(s.rt.says().map((x) => x.text), [cyr('RU(Second.)')])
  } finally {
    s.done()
  }
})

test('with translation on, the reply is said in Russian with the Russian voice', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    await saveSettings(s.f, { translate: { to: 'ru', model: 'sonnet', effort: 'low' } })
    s.f.reply(reply('a', 'Hello there.'))
    await until(() => s.rt.says().length === 1)
    const say = s.rt.says()[0]
    assert.deepEqual([say.text, say.lang, say.voice], [cyr('RU(Hello there.)'), 'ru', 'xenia'])
    const run = s.spawned.find((a) => a.includes('-p'))
    assert.deepEqual(run.slice(1, 6), ['-p', '--model', 'sonnet', '--effort', 'low'])
  } finally {
    s.done()
  }
})

test('Spanish picked: the reply is translated into Spanish and said by the Spanish voice; no Russian install needed', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: false } } })
  try {
    await saveSettings(s.f, { voices: { ...SET.defaults().voices, es: 'em_alex' }, translate: { to: 'es', model: 'haiku', effort: 'default' } })
    s.f.reply(reply('a', 'Hello there.'))
    await until(() => s.rt.says().length === 1)
    const say = s.rt.says()[0]
    assert.deepEqual([say.text, say.lang, say.voice], ['RU(Hello there.)', 'es', 'em_alex'])
    const run = s.spawned.find((a) => a.includes('-p'))
    assert.match(run[run.indexOf('--system-prompt') + 1], /^You translate a text into Spanish for a Spanish voice/)
  } finally {
    s.done()
  }
})

test('Russian may be picked before it is installed: the save is kept, the original text is spoken until then', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: false } } })
  try {
    const p = s.f.openPage()
    const next = { ...SET.defaults(), translate: { to: 'ru', model: 'haiku', effort: 'default' } }
    p.send({ type: 'save', settings: next })
    await until(() => p.posted.some((m) => m.type === 'saved'))
    assert.deepEqual(await s.f.ctx.appStorage.get(SET.KEY), next)
    s.f.reply(reply('a', 'Hello there.'))
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].text, s.rt.says()[0].lang], ['Hello there.', 'en'])
    assert.match(s.speak.last.error, /the Russian voices are not installed; spoke the original text/)
    assert.equal(s.spawned.length, 0)
  } finally {
    s.done()
  }
})

test('an old settings record (enVoice, ruVoice, Russian) keeps working', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    await s.f.ctx.appStorage.set(SET.KEY, { enVoice: 'bm_george', ruVoice: 'aidar', speed: 1.1, paused: false, inbox: { on: true, groups: ['now'] }, calendar: { on: true, lead: 2 }, translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    s.f.reply(reply('a', 'Hello there.'))
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].lang, s.rt.says()[0].voice, s.rt.says()[0].speed], ['ru', 'aidar', 1.1])
  } finally {
    s.done()
  }
})

test('Play: a Kokoro language needs only the English install; Russian needs its own', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: false } } })
  try {
    const p = s.f.openPage()
    await until(() => p.posted.some((m) => m.type === 'state'))
    const st = p.posted.find((m) => m.type === 'state')
    assert.deepEqual(st.languages.map((l) => l.code), ['en', 'ru', 'es', 'fr', 'it', 'pt-br', 'hi'])
    assert.deepEqual(st.languages.filter((l) => l.ownInstall).map((l) => l.code), ['ru'])
    p.send({ type: 'play', lang: 'es', voice: 'ef_dora', speed: 1 })
    await until(() => p.posted.some((m) => m.type === 'played'))
    assert.deepEqual(s.rt.calls.find((c) => c[0] === 'sample')[1], { lang: 'es', voice: 'ef_dora', speed: 1 })
    p.send({ type: 'play', lang: 'ru', voice: 'xenia', speed: 1 })
    await until(() => p.posted.some((m) => m.type === 'refused'))
    assert.match(p.posted.find((m) => m.type === 'refused').reason, /Install the Russian voices first/)
  } finally {
    s.done()
  }
})

test('a claude with no sentence within the first bound gives the English text and a status reason', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'hang' }, translatorOptions: { timeoutMs: 300 } })
  try {
    await saveSettings(s.f, { translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    s.f.reply(reply('a', 'Hello there.'))
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].text, s.rt.says()[0].lang], ['Hello there.', 'en'])
    assert.match(s.speak.last.error, /translation: no translated sentence within 0\.3 s; spoke the original text/)
    const out = await s.f.ccc(['status'])
    assert.match(out.stdout, /Last error: +translation: no translated sentence within/)
  } finally {
    s.done()
  }
})

test('a claude missing a flag is refused with the reason, and English is said', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_HELP_DROP: '--safe-mode' } })
  try {
    await saveSettings(s.f, { translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    s.f.reply(reply('a', 'Hello.'))
    await until(() => s.rt.says().length === 1)
    assert.equal(s.rt.says()[0].lang, 'en')
    assert.match(s.speak.last.error, /lacks --safe-mode/)
    assert.equal(s.spawned.length, 1, 'only claude --help ran')
  } finally {
    s.done()
  }
})

test('translation into Russian without the Russian voices speaks English and says why', T, async () => {
  const s = setup()
  try {
    await saveSettings(s.f, { translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    s.f.reply(reply('a', 'Hello.'))
    await until(() => s.rt.says().length === 1)
    assert.equal(s.rt.says()[0].lang, 'en')
    assert.match(s.speak.last.error, /Russian voices are not installed/)
    assert.equal(s.spawned.length, 0)
  } finally {
    s.done()
  }
})

test('a long reply is read for 6,000 characters, then the rest is on screen; a reply the app cut says so too', T, async () => {
  const s = setup()
  try {
    s.f.reply(reply('a', 'Fifty characters of a sentence that goes on and on. '.repeat(200)))
    s.f.reply(reply('b', 'Short.', { truncated: true }))
    await until(() => s.rt.says().length === 2)
    const [a, b] = [s.rt.says().find((x) => x.tabId === 'a'), s.rt.says().find((x) => x.tabId === 'b')]
    assert.ok(a.text.endsWith('The rest is on screen.'))
    assert.ok(a.text.length < 6100)
    assert.equal(b.text, 'Short.\nThe rest is on screen.')
  } finally {
    s.done()
  }
})

test('the speaker mark\'s click stops that tab; Speak switched off stops it too', T, async () => {
  const s = setup()
  try {
    await settle()
    s.f.markerClick({ tabId: 'a', toggleId: 'speak' })
    s.f.markerClick({ tabId: 'b', toggleId: 'other' })
    assert.deepEqual(s.rt.stops(), [{ tabId: 'a' }])
    s.f.sessions([waiting('a'), waiting('b', false)])
    assert.deepEqual(s.rt.stops(), [{ tabId: 'a' }, { tabId: 'b' }])
  } finally {
    s.done()
  }
})

test('playing pulses only this window\'s tabs', T, async () => {
  const s = setup()
  try {
    await settle()
    s.rt.playing({ id: '1', tabId: 'a', playing: true })
    s.rt.playing({ id: '2', tabId: 'other-window-tab', playing: true })
    s.rt.playing({ id: '1', tabId: 'a', playing: false })
    s.rt.playing({ id: '3', playing: true })
    assert.deepEqual(s.f.busy, [['a', 'speak', true], ['a', 'speak', false]])
  } finally {
    s.done()
  }
})

test('the switch is greyed out until the English voices are ready, with the reason', T, async () => {
  const s = setup({ runtime: { phase: 'missing', voices: { en: false, ru: false } } })
  try {
    assert.deepEqual(s.f.unavailable.at(-1), ['speak', 'Install the voices first (Settings › Plugins › Speak)'])
    s.rt.setState({ phase: 'installing', installing: { lang: 'en', step: 'uv', done: 0, total: 1 } })
    assert.match(s.f.unavailable.at(-1)[1], /being installed/)
    s.rt.setState({ phase: 'ready', voices: { en: true, ru: false } })
    assert.deepEqual(s.f.unavailable.at(-1), ['speak', null])
    const n = s.f.unavailable.length
    s.rt.setState({ worker: 'up' })
    assert.equal(s.f.unavailable.length, n, 'no repeat call for the same reason')
    s.f.reply(reply('a', 'Hi.'))
    await until(() => s.rt.says().length === 1)
  } finally {
    s.done()
  }
  assert.equal(unavailableReason({ supported: false }), 'Speak is not supported on this computer')
  assert.ok(unavailableReason({ phase: 'error', error: 'x'.repeat(500) }).length <= 120)
})

test('while the voices are not ready a reply says nothing', T, async () => {
  const s = setup({ runtime: { phase: 'missing', voices: { en: false, ru: false } } })
  try {
    s.f.reply(reply('a', 'Hi.'))
    await settle(20)
    assert.equal(s.rt.says().length, 0)
  } finally {
    s.done()
  }
})

test('server mode starts nothing; ccc speak and the page say why', T, async () => {
  let announcers = 0
  const s = setup({ ctx: { serverMode: true }, createAnnouncer: () => (announcers++, {}) })
  try {
    assert.equal(s.rt.calls.filter((c) => c[0] === 'create').length, 0)
    assert.equal(announcers, 0)
    s.f.reply(reply('a', 'Hi.'))
    await settle(10)
    assert.equal(s.rt.says().length, 0)
    assert.match((await s.f.ccc(['status'])).stdout, /desktop app only/)
    assert.match((await s.f.ccc(['stop'])).stdout, /desktop app only/)
    const p = s.f.openPage()
    p.send({ type: 'ready' })
    await until(() => p.posted.length === 1)
    assert.equal(p.posted[0].serverMode, true)
    p.send({ type: 'play', lang: 'en', voice: 'af_heart', speed: 1 })
    await until(() => p.posted.length === 2)
    assert.match(p.posted[1].reason, /desktop app only/)
  } finally {
    s.done()
  }
})

test('Pause all stops everything, and nothing is said while paused', T, async () => {
  const s = setup()
  try {
    const p = s.f.openPage()
    p.send({ type: 'save', settings: { ...SET.defaults(), paused: true } })
    await until(() => p.posted.some((m) => m.type === 'saved'))
    assert.deepEqual(s.rt.stops(), [{}])
    s.f.reply(reply('a', 'Hi.'))
    s.speak.sayAnnouncement({ key: 'k1', kind: 'inbox', text: 'Mail from Anna: hi.' })
    await settle(20)
    assert.equal(s.rt.says().length, 0)
  } finally {
    s.done()
  }
})

test('a stop in another window drops work started before it here', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    await saveSettings(s.f, { translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    s.f.reply(reply('a', 'Hello.'))
    await until(() => s.spawned.length >= 1)
    await s.f.ctx.appStorage.set('stoppedAt', Date.now() + 1000)
    await new Promise((r) => setTimeout(r, 600))
    assert.equal(s.rt.says().length, 0)
  } finally {
    s.done()
  }
})

test('the settings page posts only validated messages', T, async () => {
  const s = setup({ ctx: { groups: [{ id: 'now', name: 'Now' }, { id: 'waiting', name: 'Waiting' }] } })
  try {
    const p = s.f.openPage()
    p.send({ type: 'ready' })
    await until(() => p.posted.some((m) => m.type === 'state' && m.groups))
    const st = p.posted.find((m) => m.type === 'state' && m.groups)
    assert.deepEqual(st.groups, [{ id: 'now', name: 'Now' }, { id: 'waiting', name: 'Waiting' }])
    assert.equal(st.tabsOn, 2)
    assert.deepEqual(st.models, ['haiku', 'sonnet', 'opus'])
    const bad = [
      'x',
      { type: 'nope' },
      { type: 'save', settings: { ...SET.defaults(), speed: 5 } },
      { type: 'save', settings: { ...SET.defaults(), translate: { to: 'de', model: 'haiku', effort: 'default' } } },
      { type: 'save', settings: { ...SET.defaults(), voices: { ...SET.defaults().voices, es: 'af_heart' } } },
      { type: 'play', lang: 'en', voice: 'nobody', speed: 1 },
      { type: 'play', lang: 'ru', voice: 'xenia', speed: 1 },
      { type: 'play', lang: 'de', voice: 'af_heart', speed: 1 },
      { type: 'install', russian: 'yes' },
    ]
    for (const m of bad) p.send(m)
    await until(() => p.posted.filter((m) => m.type === 'refused').length >= bad.length)
    assert.equal(p.posted.filter((m) => m.type === 'refused').length, bad.length, JSON.stringify(p.posted.filter((m) => m.type === 'refused')))
    assert.equal(s.rt.calls.filter((c) => ['sample', 'install'].includes(c[0])).length, 0)
    assert.equal(await s.f.ctx.appStorage.get(SET.KEY), undefined)
    assert.match(p.posted.find((m) => m.type === 'refused' && /Russian/.test(m.reason)).reason, /Install the Russian voices first/)
  } finally {
    s.done()
  }
})

test("Stop on the sample stops the sample only, not what other windows queued", T, async () => {
  const s = setup()
  try {
    const p = s.f.openPage()
    p.send({ type: 'stopSample' })
    await until(() => s.rt.stops().length === 1)
    assert.deepEqual(s.rt.stops(), [{ kind: 'sample' }])
  } finally {
    s.done()
  }
})

test('Play calls runtime.sample; install, cancel and remove reach the runtime', T, async () => {
  const s = setup()
  try {
    const p = s.f.openPage()
    p.send({ type: 'play', lang: 'en', voice: 'bm_george', speed: 1.2 })
    await until(() => p.posted.some((m) => m.type === 'played'))
    assert.deepEqual(s.rt.calls.find((c) => c[0] === 'sample')[1], { lang: 'en', voice: 'bm_george', speed: 1.2 })
    p.send({ type: 'install', russian: true })
    p.send({ type: 'cancel' })
    p.send({ type: 'remove' })
    await until(() => s.rt.calls.some((c) => c[0] === 'remove'))
    assert.deepEqual(s.rt.calls.find((c) => c[0] === 'install')[1], { russian: true })
    assert.ok(s.rt.calls.some((c) => c[0] === 'cancel'))
  } finally {
    s.done()
  }
})

test('a save is stored whole and read back by every use', T, async () => {
  const s = setup()
  try {
    const p = s.f.openPage()
    const next = { ...SET.defaults(), voices: { ...SET.defaults().voices, en: 'bm_george' }, speed: 1.2 }
    p.send({ type: 'save', settings: next })
    await until(() => p.posted.some((m) => m.type === 'saved'))
    assert.deepEqual(await s.f.ctx.appStorage.get(SET.KEY), next)
    s.f.reply(reply('a', 'Hi.'))
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].voice, s.rt.says()[0].speed], ['bm_george', 1.2])
  } finally {
    s.done()
  }
})

test('the project settings page points at the app one', T, async () => {
  const s = setup()
  try {
    const p = s.f.openPage('project')
    assert.equal(p.posted[0].type, 'fatal')
  } finally {
    s.done()
  }
})

test('ccc speak status prints the runtime state and the last error; stop stops what is playing', T, async () => {
  const s = setup()
  try {
    assert.equal(s.f.cliName, 'speak')
    const st = await s.f.ccc(['status'])
    assert.match(st.stdout, /Voices: +ready \(English\)/)
    assert.match(st.stdout, /Last error: +none/)
    const out = await s.f.ccc(['stop'])
    assert.match(out.stdout, /Stopped/)
    assert.deepEqual(s.rt.stops(), [{}])
    assert.equal((await s.f.ccc(['bogus'])).code, 2)
  } finally {
    s.done()
  }
})

test('announcements: the announcer gets settings, ready and say; say reaches the runtime with its key', T, async () => {
  let given = null
  const s = setup({ createAnnouncer: (ctx, o) => ((given = o), { dispose() {} }) })
  try {
    await settle()
    assert.equal(typeof given.settings, 'function')
    assert.deepEqual(given.settings(), { paused: false, inbox: { on: true, groups: ['now'] }, calendar: { on: true, lead: 2 }, autopilot: { on: true } })
    assert.equal(given.ready(), true)
    given.say({ key: 'ann:1', kind: 'inbox', text: 'Mail from Anna Petrova: the contract is signed.' })
    given.say({ key: 'ann:2', kind: 'reply', text: 'never' })
    given.say({ kind: 'calendar', text: 'no key' })
    await until(() => s.rt.says().length === 1)
    await settle(10)
    const say = s.rt.says()[0]
    assert.deepEqual([say.key, say.kind, say.text, say.tabId], ['ann:1', 'inbox', 'Mail from Anna Petrova: the contract is signed.', undefined])
    assert.equal(s.rt.says().length, 1)
  } finally {
    s.done()
  }
})

test('a say that fails is recorded for the status', T, async () => {
  const s = setup()
  try {
    s.rt.sayResults.push({ result: 'failed', reason: 'the player is gone' })
    s.f.reply(reply('a', 'Hi.'))
    await until(() => s.speak.last.error)
    assert.match(s.speak.last.error, /reply: the player is gone/)
  } finally {
    s.done()
  }
})

test('an app without tab toggles or onReply still loads', T, async () => {
  const f = fakeCtx({ noToggles: true })
  delete f.ctx.sessions.onReply
  const rt = stubRuntime()
  const speak = createSpeak(f.ctx, { createRuntime: rt.createRuntime, createAnnouncer: () => ({}), voices: VOICES })
  try {
    await settle()
    assert.ok(f.logs.some((l) => /no ctx.sessions.onReply/.test(l[1])))
  } finally {
    speak.dispose()
  }
})

test('ccc speak status --json', T, async () => {
  const s = setup({ runtime: { workerPid: 77, queueLength: 0 } })
  try {
    const j = JSON.parse((await s.f.ccc(['status', '--json'])).stdout)
    assert.deepEqual([j.phase, j.workerPid, j.queueLength, j.testMode, j.lastError], ['ready', 77, 0, false, null])
  } finally {
    s.done()
  }
})

test("test mode is the runtime's: status, --json and the page say so only when its state does", T, async () => {
  const s = setup({ runtime: { testMode: true } })
  try {
    assert.match((await s.f.ccc(['status'])).stdout, /TEST MODE/)
    assert.equal(JSON.parse((await s.f.ccc(['status', '--json'])).stdout).testMode, true)
    const page = s.f.openPage()
    page.send({ type: 'ready' })
    await until(() => page.posted.some((m) => m.type === 'state'))
    assert.equal(page.posted.find((m) => m.type === 'state').testMode, true)
  } finally {
    s.done()
  }
  const off = setup()
  try {
    assert.doesNotMatch((await off.f.ccc(['status'])).stdout, /TEST MODE/)
  } finally {
    off.done()
  }
})

test('no environment variable reaches the host: a claude named in BRONOS_SPEAK_TEST_CLAUDE is never run', T, () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'host.js'), 'utf8')
  assert.doesNotMatch(src, /process\.env|BRONOS_SPEAK_TEST/)
})

// ---- a translated reply, said sentence by sentence as the translation is written ----

const RU = { translate: { to: 'ru', model: 'haiku', effort: 'default' } }

test('a translated reply starts on its first sentence, grows by appends in order, then ends', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_DELTA_MS: '15' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'One is here. Two is there. Three.'))
    await until(() => s.rt.ends().length === 1)
    const [say] = s.rt.says()
    assert.equal(s.rt.says().length, 1)
    assert.deepEqual([say.text, say.lang, say.voice, say.stream, say.tabId, say.kind], [cyr('RU(One is here.'), 'ru', 'xenia', true, 'a', 'reply'])
    const appends = s.rt.appends()
    assert.ok(appends.length >= 1 && appends.every(([id]) => id === say.id))
    assert.equal([say.text, ...appends.map(([, t]) => t)].join(' '), cyr('RU(One is here. Two is there. Three.)'))
    assert.deepEqual(s.rt.ends(), [say.id])
    const at = (op) => s.rt.calls.findLastIndex((c) => c[0] === op)
    assert.ok(at('end') > at('append') && at('append') > at('say'), 'say, then the appends, then end')
    assert.equal(s.speak.last.error, null)
    const run = s.spawned.find((a) => a.includes('-p'))
    assert.equal(run[run.indexOf('--output-format') + 1], 'stream-json')
  } finally {
    s.done()
  }
})

test('a translation that fails before its first sentence says the English original and why', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'fail' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'Hello there.'))
    await until(() => s.rt.says().length === 1)
    const say = s.rt.says()[0]
    assert.deepEqual([say.text, say.lang, say.stream], ['Hello there.', 'en', undefined])
    assert.match(s.speak.last.error, /translation: claude exited with code 1: Error: something broke; spoke the original text/)
    assert.deepEqual(s.rt.ends(), [])
  } finally {
    s.done()
  }
})

test('the first-speech bound holds until the say is made: a slow stop check after the first sentence still falls back', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, pieceOptions: { firstSentenceMs: 300 } })
  try {
    await saveSettings(s.f, RU)
    // The stop stamp's read turns slow once claude runs: the check before the first say outlasts the bound.
    const get = s.f.ctx.appStorage.get.bind(s.f.ctx.appStorage)
    s.f.ctx.appStorage.get = async (k) => {
      if (k === 'stoppedAt' && s.spawned.some((a) => a.includes('-p'))) await new Promise((r) => setTimeout(r, 800))
      return get(k)
    }
    s.f.reply(reply('a', 'Hello there.'))
    await until(() => s.rt.says().length === 1)
    await new Promise((r) => setTimeout(r, 1200))
    assert.deepEqual(s.rt.says().map((x) => [x.text, x.lang, x.stream]), [['Hello there.', 'en', undefined]])
    assert.match(s.speak.last.error, /translation: no translated sentence within 0\.3 s; spoke the original text/)
  } finally {
    s.done()
  }
})

test('a translation that fails after its first sentence stops the reading there: the item ends, no English', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'fail-mid' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'First one. Second one.'))
    await until(() => s.rt.ends().length === 1)
    assert.deepEqual(s.rt.says().map((x) => [x.text, x.lang]), [[cyr('RU(First one.'), 'ru']])
    assert.deepEqual(s.rt.appends(), [])
    assert.match(s.speak.last.error, /translation: claude exited with code 1: Error: the stream broke; stopped reading there/)
  } finally {
    s.done()
  }
})

test('a translation with no new text for its idle bound stops the reading there', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'stall' }, translatorOptions: { idleMs: 300 } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'First one. Second one.'))
    await until(() => s.rt.ends().length === 1)
    assert.equal(s.rt.says().length, 1)
    assert.match(s.speak.last.error, /translation: no new text for 0\.3 s; stopped reading there/)
  } finally {
    s.done()
  }
})

test("the tab's next turn while the translation streams: claude is killed, the item stopped (never ended), no error", T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'stall' } })
  try {
    await saveSettings(s.f, RU)
    await settle()
    s.f.sessions([waiting('a'), waiting('b')])
    s.f.reply(reply('a', 'First one. Second one.'))
    await until(() => s.rt.says().length === 1)
    const id = s.rt.says()[0].id
    const t0 = Date.now()
    s.f.sessions([working('a'), waiting('b')])
    await until(() => s.f.logs.some(([, m]) => /translation #\d+ end: cancelled/.test(m))) // not the 15 s stall bound
    assert.ok(Date.now() - t0 < 2000)
    await settle(20)
    // The tab's stop ended the item at the worker: no second stop by its id (a Repeat may hold that id).
    assert.deepEqual(s.rt.stops(), [{ tabId: 'a' }])
    assert.deepEqual(s.rt.open(), [], 'the item is over: ' + id)
    assert.deepEqual(s.rt.ends(), [])
    assert.equal(s.speak.last.error, null)
  } finally {
    s.done()
  }
})

test('a streamed item ended by the worker first (replaced, a Stop click) ends its translation too', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'stall' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'First one. Second one.'))
    await until(() => s.rt.open().length === 1)
    const id = s.rt.open()[0]
    s.rt.finish(id, 'stopped')
    await until(() => s.f.logs.some(([, m]) => /translation #\d+ end: cancelled/.test(m)))
    await settle(20)
    assert.deepEqual(s.rt.ends(), [])
    assert.deepEqual(s.rt.stops(), [], 'over at the worker already: no stop (a replay may hold its id)')
    assert.match(s.speak.last.result, /reply: stopped/)
    assert.equal(s.speak.last.error, null)
  } finally {
    s.done()
  }
})

test('Repeat while the reply still streams: the replay (the row\'s id) survives the original\'s end, no stop by that id', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'stall' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'First one. Second one.'))
    await until(() => s.rt.open().length === 1)
    const id = s.rt.open()[0]
    // The worker plays the replay under the row's id and answers the original replaced.
    s.rt.finish(id, 'replaced')
    const ends = () => s.f.logs.map(([, m]) => m).filter((l) => /translation #\d+ end/.test(l))
    await until(() => ends().length === 1)
    await settle(20)
    assert.ok(!s.rt.stops().some((o) => o.id === id), 'a stop by the row id would stop the replay')
    assert.deepEqual(s.rt.ends(), [])
    assert.match(ends()[0], /end: cancelled/)
  } finally {
    s.done()
  }
})

test('a newer reply in the same tab while the older one streams: the older run is killed and stopped, the newer one said', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'stall' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'Old one. More of it.'))
    await until(() => s.rt.says().length === 1)
    const old = s.rt.says()[0].id
    s.f.reply(reply('a', 'New one. More of it.'))
    await until(() => s.rt.says().length === 2)
    assert.equal(s.rt.says()[1].text, cyr('RU(New one.'))
    await until(() => s.rt.stops().some((o) => o.id === old))
    assert.ok(!s.rt.ends().includes(old))
    assert.ok(!s.rt.appends().some(([id]) => id === old))
  } finally {
    s.done()
  }
})

// ---- a reply in pieces ----

// No digit in them: a Russian reply's digits go to the word map, which the order checks do not need.
const NAMES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen']
/** A long reply: n paragraphs of about 300 characters, the first sentence of each naming it ("Part three starts."). */
const para = (i, len = 300) => {
  let t = `Part ${NAMES[i]} starts.`
  for (let k = 0; t.length < len - 30; k++) t += ` Filler goes on and on.`
  return t
}
const longReply = (n) => Array.from({ length: n }, (_, i) => para(i)).join('\n\n')
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const runs = (s) => s.children.filter((c) => c.argv.includes('-p'))
/** The paragraphs a Russian reply's said text names, in the order said. */
const order = (text) => [...text.matchAll(/Парт (\S+) стартс\./g)].map((m) => NAMES.map(cyr).indexOf(m[1]))

test('a long reply in Russian: translated in pieces with one --help check, said in source order as one item', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_SLOW_ON: 'Part one starts', FAKE_CLAUDE_SLOW_MS: '400' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', longReply(5)))
    await until(() => s.rt.ends().length === 1)
    const say = s.rt.says()[0]
    assert.deepEqual([s.rt.says().length, say.stream, say.lang], [1, true, 'ru'])
    const all = [say.text, ...s.rt.appends().map(([, t]) => t)].join(' ')
    assert.deepEqual(order(all), [0, 1, 2, 3, 4])
    assert.equal(s.spawned.filter((a) => a[1] === '--help').length, 1)
    assert.equal(runs(s).length, 2) // the head (the first paragraph: 300 characters) and the rest
    const lines = s.f.logs.map(([, m]) => m).filter((l) => /translation #\d+ end/.test(l))
    assert.match(lines.at(-1), /^speak: translation #\d+ end: ok, \d+ ms, 2 pieces, first sentence \d+ ms$/)
    assert.equal(s.speak.last.error, null)
  } finally {
    s.done()
  }
})

test('the translation cap is host-wide: two tabs with long replies never run more than four claude at once', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_SLOW_ON: 'Part', FAKE_CLAUDE_SLOW_MS: '300' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', longReply(12)))
    s.f.reply(reply('b', longReply(12)))
    let most = 0
    const t = setInterval(() => (most = Math.max(most, runs(s).filter((c) => alive(c.pid)).length)), 15)
    await until(() => s.rt.ends().length === 2, 8000)
    clearInterval(t)
    assert.ok(most >= 3 && most <= 4, 'live at most: ' + most)
  } finally {
    s.done()
  }
})

// Every way a reply goes stale: its running pieces are killed and its queued ones never start.
for (const [name, act] of [
  ['a newer reply from the same tab', (s) => s.f.reply(reply('a', 'Newer.'))],
  ["the tab's next turn", (s) => s.f.sessions([working('a'), waiting('b')])],
  ["a stop (the speaker mark's click)", (s) => s.f.markerClick({ tabId: 'a', toggleId: 'speak' })],
  ['Pause all', (s) => s.f.openPage().send({ type: 'save', settings: { ...SET.defaults(), ...RU, paused: true } })],
  ['ccc speak stop', (s) => s.f.ccc(['stop'])],
]) {
  test(`${name} kills every running piece of the reply and starts none of its queued ones`, T, async () => {
    // One slot: the head runs (and hangs), the rest waits for the slot.
    const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_HANG_ON: 'Part' }, translatorOptions: { maxRuns: 1 } })
    try {
      await saveSettings(s.f, RU)
      await settle()
      s.f.sessions([waiting('a'), waiting('b')])
      s.f.reply(reply('a', longReply(4)))
      await until(() => runs(s).length === 1)
      await settle(150)
      const head = runs(s)[0]
      assert.ok(alive(head.pid))
      assert.equal(runs(s).length, 1, 'the head running, the rest queued')
      await act(s)
      await until(() => !alive(head.pid))
      if (name.startsWith('a newer')) await until(() => s.rt.says().length === 1)
      await settle(300)
      // The queued rest never started (a newer reply's own run is the only new one).
      assert.equal(runs(s).length, name.startsWith('a newer') ? 2 : 1)
      assert.equal(s.speak.last.error, null)
    } finally {
      s.done()
    }
  })
}

test('a stop in another window: a reply waiting for a slot reads the shared stamp before each spawn, and starts nothing', T, async () => {
  // One slot, held by tab b's run (it hangs until its idle bound); tab a's reply waits behind it for its --help check.
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_HANG_ON: 'Holder' }, translatorOptions: { maxRuns: 1, idleMs: 500 } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('b', 'Holder text.'))
    await until(() => runs(s).length === 1)
    s.f.reply(reply('a', longReply(4)))
    await settle(20)
    // Another window's Stop or Pause all: this window learns it only from the shared stamp.
    await s.f.ctx.appStorage.set('stoppedAt', Date.now())
    const ends = () => s.f.logs.map(([, m]) => m).filter((l) => /translation #\d+ end/.test(l))
    await until(() => ends().length === 2)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(s.spawned.filter((a) => a[1] === '--help').length, 1, "only b's check ran")
    assert.equal(runs(s).length, 1, "only b's run: a started none")
    assert.equal(s.rt.says().length, 0)
    assert.ok(ends().some((l) => /end: cancelled, \d+ ms, 2 pieces/.test(l)), ends().join(' | '))
  } finally {
    s.done()
  }
})

// longReply(3): the head is parts zero and one (one is under 300 characters), the rest is part two.
test('the voice starved while the next piece gives nothing: the reply ends there after the stall, with why', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_HANG_ON: 'Part two starts' }, pieceOptions: { starvedMs: 300 } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', longReply(3)))
    // All of the opening piece handed over (its last sentence goes when its run ends; a hand-over after the report
    // would take it back): the fake's answer ends with ")".
    const handed = () => [s.rt.says()[0].text, ...s.rt.appends().map(([, t]) => t)].join(' ')
    await until(() => s.rt.says().length === 1 && handed().endsWith(')'))
    s.rt.starve(s.rt.open()[0], true) // the voice said it all
    await until(() => s.rt.ends().length === 1)
    assert.match(s.speak.last.error, /translation: the translation stalled: the voice waited 0\.3 s for the next text; stopped reading there/)
  } finally {
    s.done()
  }
})

test('a slow piece while the voice is still busy: not cut, and a starved report taken back stops the stall', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_SLOW_ON: 'Part two starts', FAKE_CLAUDE_SLOW_MS: '900' }, pieceOptions: { starvedMs: 300 } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', longReply(3)))
    await until(() => s.rt.open().length === 1)
    const id = s.rt.open()[0]
    // A report the worker sent before an append reached it, then took back: no stall runs meanwhile.
    s.rt.starve(id, true)
    s.rt.starve(id, false)
    await until(() => s.rt.ends().length === 1)
    assert.equal(s.speak.last.error, null)
    const all = [s.rt.says()[0].text, ...s.rt.appends().map(([, t]) => t)].join(' ')
    assert.deepEqual(order(all), [0, 1, 2])
  } finally {
    s.done()
  }
})

test('Russian: a sentence the reminder left with a digit is held back and said with the word map\'s words', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'First one. Run 2 tests now.'))
    await until(() => s.rt.ends().length === 1)
    const said = [s.rt.says()[0].text, ...s.rt.appends().map(([, t]) => t)]
    assert.deepEqual(said, [cyr('RU(First one.'), cyr('Run') + ' два ' + cyr('tests now.)')])
    const map = s.spawned.filter((a) => a[a.indexOf('--output-format') + 1] === 'json')
    assert.equal(map.length, 1)
    const line = s.f.logs.map(([, m]) => m).filter((l) => /translation #\d+ end/.test(l)).at(-1)
    assert.match(line, /, 1 piece, first sentence \d+ ms, 1 word map$/)
    assert.equal(s.speak.last.error, null)
  } finally {
    s.done()
  }
})

test('a word map that fails: the held sentence is said unfixed, and the end line says so', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MAP: 'fail' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'First one. Run 2 tests now.'))
    await until(() => s.rt.ends().length === 1)
    assert.deepEqual(s.rt.appends().map(([, t]) => t), [cyr('Run 2 tests now.)')])
    const line = s.f.logs.map(([, m]) => m).filter((l) => /translation #\d+ end/.test(l)).at(-1)
    assert.match(line, /, 1 word map \(1 failed\)$/)
  } finally {
    s.done()
  }
})

test('a stop while the word map runs kills it, and nothing more of the reply is said', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MAP: 'hang' } })
  try {
    await saveSettings(s.f, RU)
    await settle()
    s.f.sessions([waiting('a'), waiting('b')])
    s.f.reply(reply('a', 'First one. Run 2 tests now.'))
    const isMap = (c) => c.argv[c.argv.indexOf('--output-format') + 1] === 'json'
    await until(() => s.children.some(isMap))
    const map = s.children.find(isMap)
    await settle(100)
    assert.ok(alive(map.pid))
    s.f.markerClick({ tabId: 'a', toggleId: 'speak' })
    await until(() => !alive(map.pid))
    await settle(200)
    assert.deepEqual(s.rt.appends(), [])
    assert.equal(s.speak.last.error, null)
  } finally {
    s.done()
  }
})
