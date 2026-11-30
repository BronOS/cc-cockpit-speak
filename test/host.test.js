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

function setup({ runtime = {}, ctx: ctxOpts = {}, env, translatorOptions, createAnnouncer, sessions } = {}) {
  const f = fakeCtx({ sessions: sessions || [waiting('a'), waiting('b')], ...ctxOpts })
  const rt = stubRuntime(runtime)
  const procs = processes({ FAKE_CLAUDE_MODE: 'ok', ...(env || {}) })
  const spawned = []
  const spawn = (argv, o) => (spawned.push(argv), procs.spawn(argv, o))
  const speak = createSpeak(f.ctx, {
    createRuntime: rt.createRuntime,
    createAnnouncer: createAnnouncer || (() => ({ dispose() {} })),
    voices: VOICES,
    spawn,
    translatorOptions: { bin: FAKE, ...(translatorOptions || {}) },
  })
  const done = () => (speak.dispose(), procs.killAll())
  return { f, rt, speak, spawned, done }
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

test("the tab's next turn while the translation streams: claude is killed, the item stopped and ended, no error", T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'stall' } })
  try {
    await saveSettings(s.f, RU)
    await settle()
    s.f.sessions([waiting('a'), waiting('b')])
    s.f.reply(reply('a', 'First one. Second one.'))
    await until(() => s.rt.says().length === 1)
    const t0 = Date.now()
    s.f.sessions([working('a'), waiting('b')])
    await until(() => s.rt.ends().length === 1) // the 15 s stall bound is not what ended it
    assert.ok(Date.now() - t0 < 2000)
    assert.deepEqual(s.rt.stops(), [{ tabId: 'a' }])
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
    await until(() => s.rt.ends().length === 1)
    assert.match(s.speak.last.result, /reply: stopped/)
    assert.equal(s.speak.last.error, null)
  } finally {
    s.done()
  }
})

test('a newer reply in the same tab while the older one streams: the older run is killed and ended, the newer one said', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } }, env: { FAKE_CLAUDE_MODE: 'stall' } })
  try {
    await saveSettings(s.f, RU)
    s.f.reply(reply('a', 'Old one. More of it.'))
    await until(() => s.rt.says().length === 1)
    const old = s.rt.says()[0].id
    s.f.reply(reply('a', 'New one. More of it.'))
    await until(() => s.rt.says().length === 2)
    assert.equal(s.rt.says()[1].text, cyr('RU(New one.'))
    await until(() => s.rt.ends().includes(old))
    assert.ok(!s.rt.appends().some(([id]) => id === old))
  } finally {
    s.done()
  }
})
