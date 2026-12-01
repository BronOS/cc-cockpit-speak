'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createSpeak, unavailableReason } = require('../host')
const SET = require('../lib/settings')
const { fakeCtx, settle, until } = require('./helpers/fake-ctx')
const { stubRuntime } = require('./helpers/stub-runtime')

const T = { timeout: 10000 }
const VOICES = { en: [{ id: 'af_heart', label: 'Heart (US, female)' }, { id: 'bm_george', label: 'George (British, male)' }], ru: [{ id: 'xenia', label: 'Xenia (female)' }, { id: 'aidar', label: 'Aidar (male)' }], es: [{ id: 'ef_dora', label: 'Dora (female)' }, { id: 'em_alex', label: 'Alex (male)' }], hi: [{ id: 'hf_alpha', label: 'Alpha (female)' }] }
const waiting = (tabId, on = true) => ({ tabId, status: 'waiting', toggles: on ? ['speak'] : [] })
const working = (tabId, on = true) => ({ tabId, status: 'working', toggles: on ? ['speak'] : [] })

function setup({ runtime = {}, ctx: ctxOpts = {}, createAnnouncer, sessions } = {}) {
  const f = fakeCtx({ sessions: sessions || [waiting('a'), waiting('b')], ...ctxOpts })
  const rt = stubRuntime(runtime)
  const speak = createSpeak(f.ctx, {
    createRuntime: rt.createRuntime,
    createAnnouncer: createAnnouncer || (() => ({ dispose() {} })),
    voices: VOICES,
  })
  const done = () => speak.dispose()
  return { f, rt, speak, done }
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

test('an empty reply says nothing; a code-only reply says only its note', T, async () => {
  const s = setup()
  try {
    s.f.reply(reply('a', '   '))
    await settle(20)
    assert.equal(s.rt.says().length, 0)
    s.f.reply(reply('b', '```js\nconst x = 1\n```'))
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].tabId, s.rt.says()[0].text], ['b', 'See the code on screen.'])
  } finally {
    s.done()
  }
})

test('a reply in a script no voice reads (Chinese) says nothing, not its punctuation, cut or not', T, async () => {
  const s = setup()
  try {
    s.f.reply(reply('a', '完成了，测试都通过了。'))
    s.f.reply(reply('b', '完成了，测试都通过了。', { truncated: true }))
    await settle(30)
    assert.deepEqual(s.rt.says(), [])
    assert.equal(s.speak.last.error, null)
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

test('a reply goes stale before its say when the next turn starts or a newer reply comes: only the newest is said', T, async () => {
  const s = setup()
  try {
    await settle()
    s.f.sessions([waiting('a'), waiting('b')])
    s.f.reply(reply('a', 'First answer.'))
    s.f.sessions([working('a'), waiting('b')]) // the next turn, while the settings are read
    s.f.reply(reply('b', 'Old one.'))
    s.f.reply(reply('b', 'New one.'))
    await settle(30)
    assert.deepEqual(s.rt.says().map((x) => [x.tabId, x.text]), [['b', 'New one.']])
  } finally {
    s.done()
  }
})

test('a Russian reply is read as written by the Russian voice, its notes in Russian', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    await saveSettings(s.f, { voices: { ...SET.defaults().voices, ru: 'aidar' } })
    s.f.reply(reply('a', 'Готово. Поправил `lib/clean.js`:\n\n```js\nx()\n```\n\nТесты проходят.'))
    await until(() => s.rt.says().length === 1)
    const say = s.rt.says()[0]
    assert.deepEqual([say.text, say.lang, say.voice], ['Готово. Поправил clean.\nКод на экране.\nТесты проходят.', 'ru', 'aidar'])
    assert.equal(s.speak.last.error, null)
  } finally {
    s.done()
  }
})

test('a Spanish reply is read by the Spanish voice; a Hindi one by the Hindi voice; no Russian install needed', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: false } } })
  try {
    await saveSettings(s.f, { voices: { ...SET.defaults().voices, es: 'em_alex' } })
    s.f.reply(reply('a', 'Listo. He quitado la traducción y ahora la página de ajustes ya no pide un modelo.'))
    s.f.reply(reply('b', 'हो गया। मैंने अनुवाद हटा दिया है।'))
    await until(() => s.rt.says().length === 2)
    const by = (tab) => s.rt.says().find((x) => x.tabId === tab)
    assert.deepEqual([by('a').lang, by('a').voice], ['es', 'em_alex'])
    assert.deepEqual([by('b').text, by('b').lang, by('b').voice], ['हो गया। मैंने अनुवाद हटा दिया है।', 'hi', 'hf_alpha'])
    assert.equal(s.speak.last.error, null)
  } finally {
    s.done()
  }
})

test('the rest is on screen in the reply\'s language', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    s.f.reply(reply('a', 'Короткий ответ.', { truncated: true }))
    await until(() => s.rt.says().length === 1)
    assert.equal(s.rt.says()[0].text, 'Короткий ответ.\nОстальное на экране.')
  } finally {
    s.done()
  }
})

test('a Russian reply without the Russian voices: the English voice, "the Russian words", and the status says why', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: false } } })
  try {
    s.f.reply(reply('a', 'Готово, всё работает. Поправил `lib/clean.js`.'))
    await until(() => s.rt.says().length === 1)
    const say = s.rt.says()[0]
    assert.deepEqual([say.lang, say.voice], ['en', 'af_heart'])
    assert.equal(say.text, 'the Russian words clean.') // one run of Cyrillic across its punctuation
    assert.match(s.speak.last.error, /the Russian voices are not installed \(Settings › Plugins › Speak\); read with the English voice/)
    const out = await s.f.ccc(['status'])
    assert.match(out.stdout, /Last error: +the Russian voices are not installed/)
  } finally {
    s.done()
  }
})

test('Russian replies without the Russian voices: one "the Russian words" for a run of paragraphs, and the status is written once', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: false } } })
  try {
    s.f.reply(reply('a', 'Готово.\n\nВсё работает.\n\nТесты проходят.'))
    await until(() => s.rt.says().length === 1)
    assert.equal(s.rt.says()[0].text, 'the Russian words.')
    s.f.reply(reply('b', 'Ещё один ответ.'))
    await until(() => s.rt.says().length === 2)
    const warned = s.f.logs.filter(([lvl, m]) => lvl === 'warn' && /Russian voices are not installed/.test(m))
    assert.equal(warned.length, 1, 'the same status is not rewritten for every reply')
    assert.match(s.speak.last.error, /Russian voices are not installed/)
  } finally {
    s.done()
  }
})

test('Russian installed but its worker not up yet (it restarts with Silero): the reply is read in English, never lost', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true }, liveVoices: { en: true, ru: false } } })
  try {
    s.f.reply(reply('a', 'Готово.\n\nВсё работает.'))
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].lang, s.rt.says()[0].voice, s.rt.says()[0].text], ['en', 'af_heart', 'the Russian words.'])
    assert.match(s.speak.last.error, /the Russian voices are not running yet; read with the English voice/)
    s.rt.setState({ liveVoices: { en: true, ru: true } })
    s.f.reply(reply('a', 'Готово.'))
    await until(() => s.rt.says().length === 2)
    assert.deepEqual([s.rt.says()[1].lang, s.rt.says()[1].text], ['ru', 'Готово.'])
  } finally {
    s.done()
  }
})

test('an English reply quoting a short Russian phrase stays English', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    s.f.reply(reply('a', 'You asked me to "сделать проще", so I removed the translation step and the settings page.'))
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].lang, s.rt.says()[0].text], ['en', 'You asked me to the Russian words, so I removed the translation step and the settings page.'])
  } finally {
    s.done()
  }
})

test('a 0.1.2 settings record (translate into Russian) keeps its voices and speed; the translate key is ignored', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    const saved = { voices: { ...SET.defaults().voices, en: 'bm_george', ru: 'aidar' }, speed: 1.1, paused: false, inbox: { on: true, groups: ['now'] }, calendar: { on: true, lead: 2 }, autopilot: { on: true }, translate: { to: 'ru', model: 'haiku', effort: 'default' } }
    await s.f.ctx.appStorage.set(SET.KEY, saved)
    s.f.reply(reply('a', 'Hello there, the build is green.'))
    s.f.reply(reply('b', 'Привет, сборка зелёная.'))
    await until(() => s.rt.says().length === 2)
    const by = (tab) => s.rt.says().find((x) => x.tabId === tab)
    assert.deepEqual([by('a').lang, by('a').voice, by('a').speed], ['en', 'bm_george', 1.1], 'English stays English: nothing is translated')
    assert.deepEqual([by('b').lang, by('b').voice, by('b').speed], ['ru', 'aidar', 1.1])
  } finally {
    s.done()
  }
})

test('an old settings record (enVoice, ruVoice) keeps working', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    await s.f.ctx.appStorage.set(SET.KEY, { enVoice: 'bm_george', ruVoice: 'aidar', speed: 1.1, paused: false, inbox: { on: true, groups: ['now'] }, calendar: { on: true, lead: 2 }, translate: { to: 'ru', model: 'haiku', effort: 'default' } })
    s.f.reply(reply('a', 'Привет.'))
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].lang, s.rt.says()[0].voice, s.rt.says()[0].speed], ['ru', 'aidar', 1.1])
  } finally {
    s.done()
  }
})

test('announcements pick their voice by script: an English template with a Russian subject is Russian', T, async () => {
  const s = setup({ runtime: { voices: { en: true, ru: true } } })
  try {
    s.speak.sayAnnouncement({ key: 'k1', kind: 'inbox', text: 'Mail from Anna Petrova: договор подписан, оплата завтра.' })
    s.speak.sayAnnouncement({ key: 'k2', kind: 'calendar', text: 'Standup in 2 minutes.' })
    await until(() => s.rt.says().length === 2)
    const by = (key) => s.rt.says().find((x) => x.key === key)
    assert.deepEqual([by('k1').lang, by('k1').voice, by('k1').text], ['ru', 'xenia', 'Mail from Anna Petrova: договор подписан, оплата завтра.'])
    assert.deepEqual([by('k2').lang, by('k2').voice], ['en', 'af_heart'])
  } finally {
    s.done()
  }
  const noRu = setup()
  try {
    noRu.speak.sayAnnouncement({ key: 'k1', kind: 'inbox', text: 'Mail from Anna Petrova: договор подписан, оплата завтра.' })
    await until(() => noRu.rt.says().length === 1)
    assert.deepEqual([noRu.rt.says()[0].lang, noRu.rt.says()[0].text], ['en', 'Mail from Anna Petrova: the Russian words.'])
    assert.match(noRu.speak.last.error, /Russian voices are not installed/)
  } finally {
    noRu.done()
  }
})

test('announcements: only the script picks the voice, since their templates are English; replies keep the full detector', T, async () => {
  const s = setup()
  try {
    s.speak.sayAnnouncement({ key: 'k1', kind: 'inbox', text: 'Mail from Anna Petrova: El archivo ya está listo.' })
    await until(() => s.rt.says().length === 1)
    assert.deepEqual([s.rt.says()[0].lang, s.rt.says()[0].voice], ['en', 'af_heart'])
    s.speak.sayAnnouncement({ key: 'k2', kind: 'inbox', text: 'Mail from Anna: बैठक कल सुबह है, सब तैयार है।' })
    await until(() => s.rt.says().length === 2)
    assert.deepEqual([s.rt.says()[1].lang, s.rt.says()[1].voice], ['hi', 'hf_alpha'])
    s.f.reply(reply('a', 'El archivo ya está listo.'))
    await until(() => s.rt.says().length === 3)
    assert.deepEqual([s.rt.says()[2].lang, s.rt.says()[2].voice], ['es', 'ef_dora'])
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
  const s = setup()
  try {
    // Another window's Stop, stamped after this reply started and read before its say.
    await s.f.ctx.appStorage.set('stoppedAt', Date.now() + 1000)
    s.f.reply(reply('a', 'Hello.'))
    s.speak.sayAnnouncement({ key: 'k1', kind: 'inbox', text: 'Mail from Anna: hi.' })
    await settle(30)
    assert.equal(s.rt.says().length, 0)
  } finally {
    s.done()
  }
})

/**
 * Holds every read of the settings until release(): a reply or an announcement is then in flight, its event taken and
 * its say not made yet. held() is how many reads wait.
 */
function holdSettingsReads(f) {
  const get = f.ctx.appStorage.get
  const waiting = []
  let holding = true
  f.ctx.appStorage.get = (k) => {
    if (!holding || k !== SET.KEY) return get(k)
    return new Promise((resolve) => waiting.push(() => resolve(get(k))))
  }
  return {
    held: () => waiting.length,
    release() {
      holding = false
      for (const go of waiting.splice(0)) go()
    },
  }
}

test('a stop in another window while a reply and an announcement are being prepared: neither is said', T, async () => {
  const s = setup()
  try {
    await settle()
    const gate = holdSettingsReads(s.f)
    s.f.reply(reply('a', 'Hello.'))
    s.speak.sayAnnouncement({ key: 'k1', kind: 'inbox', text: 'Mail from Anna: hi.' })
    await until(() => gate.held() >= 2)
    // Another window's Stop or Pause all, now: after both started, before either is said. This window learns it only
    // from the shared stamp.
    await s.f.ctx.appStorage.set('stoppedAt', Date.now())
    gate.release()
    await settle(30)
    assert.equal(s.rt.says().length, 0)
  } finally {
    s.done()
  }
})

test('the same in-flight wait with no stop: both are said (the gate itself drops nothing)', T, async () => {
  const s = setup()
  try {
    await settle()
    const gate = holdSettingsReads(s.f)
    s.f.reply(reply('a', 'Hello.'))
    s.speak.sayAnnouncement({ key: 'k1', kind: 'inbox', text: 'Mail from Anna: hi.' })
    await until(() => gate.held() >= 2)
    gate.release()
    await until(() => s.rt.says().length === 2)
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
    assert.equal('models' in st, false)
    const bad = [
      'x',
      { type: 'nope' },
      { type: 'save', settings: { ...SET.defaults(), speed: 5 } },
      { type: 'save', settings: { ...SET.defaults(), translate: { to: 'ru', model: 'haiku', effort: 'default' } } },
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

test('the host reads no environment variable and runs no process of its own (the runtime runs the worker)', T, () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'host.js'), 'utf8')
  assert.doesNotMatch(src, /process\.env|BRONOS_SPEAK_TEST|ctx\.processes|child_process/)
})
