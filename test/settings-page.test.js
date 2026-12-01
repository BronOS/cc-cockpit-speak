'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const L = require('../settings/logic')
const { defaults } = require('../lib/settings')

const T = { timeout: 5000 }

test('the install box follows the runtime state', T, () => {
  assert.equal(L.installView(null).mode, 'absent')
  assert.equal(L.installView({ phase: 'missing', supported: false }).mode, 'unsupported')
  assert.deepEqual(L.installView({ phase: 'missing', voices: { en: false } }).chip, { label: 'Not installed', off: true })
  const i = L.installView({ phase: 'installing', installing: { lang: 'en', step: 'Kokoro model', done: 182e6, total: 337e6 } })
  assert.equal(i.mode, 'installing')
  assert.equal(i.step, 'Kokoro model: 182 of 337 MB')
  assert.equal(i.percent, 54)
  assert.equal(L.installView({ phase: 'installing', installing: null }).percent, null)
  assert.equal(L.installView({ phase: 'error', error: 'checksum' }).error, 'checksum')
  // An install that failed (maybe at its first step) is not "the voices stopped": those were never there.
  assert.equal(L.installView({ phase: 'error', error: 'checksum', voices: { en: false, ru: false } }).title, 'The install did not finish')
  assert.equal(L.installView({ phase: 'error', error: 'checksum' }).title, 'The install did not finish')
  assert.equal(L.installView({ phase: 'error', error: 'no player', voices: { en: true, ru: false } }).title, 'The voices stopped')
  const r = L.installView({ phase: 'ready', voices: { en: true, ru: true }, worker: 'up', player: 'afplay' })
  assert.deepEqual([r.mode, r.chip.label, r.ru, r.player], ['ready', 'Ready', true, 'afplay'])
  assert.equal(L.installView({ phase: 'ready', voices: { en: false } }).mode, 'missing')
})

test('tabs on, in words', T, () => {
  assert.equal(L.tabsOnText(0), 'No tabs on in this window')
  assert.equal(L.tabsOnText(1), '1 tab on in this window')
  assert.equal(L.tabsOnText(2), '2 tabs on in this window')
})

test('a change makes a new settings object and leaves the old one', T, () => {
  const d = defaults()
  const n = L.withChange(d, ['calendar', 'lead'], 5)
  assert.equal(n.calendar.lead, 5)
  assert.equal(d.calendar.lead, 2)
})

test('groups: Inbox\'s, then picked ones Inbox does not show, never an empty list', T, () => {
  assert.deepEqual(L.groupChoices([{ id: 'now', name: 'Now' }], ['now', 'old']), [{ id: 'now', name: 'Now' }, { id: 'old', name: 'old', missing: true }])
  assert.deepEqual(L.groupChoices(null, []), [{ id: 'now', name: 'Now' }])
  assert.deepEqual(L.toggleGroup(['now'], 'rest', true), ['now', 'rest'])
  assert.deepEqual(L.toggleGroup(['now', 'rest'], 'now', false), ['rest'])
})

test('the lead time box takes whole minutes in range only', T, () => {
  const r = { min: 0, max: 60 }
  assert.equal(L.leadOf('0', r), 0)
  assert.equal(L.leadOf(' 15 ', r), 15)
  assert.equal(L.leadOf('61', r), null)
  assert.equal(L.leadOf('1.5', r), null)
  assert.equal(L.leadOf('', r), null)
})

test('install steps: the ones the page saw are done, then the current one; a new install starts over', T, () => {
  const v = (step, lang = 'en') => L.installView({ phase: 'installing', installing: { lang, step, done: 1, total: 2 } })
  let s = L.stepsSeen(null, v('uv'))
  s = L.stepsSeen(s, v('uv'))
  s = L.stepsSeen(s, v('Python 3.12 and packages'))
  s = L.stepsSeen(s, v('Kokoro model'))
  assert.deepEqual(s, { lang: 'en', steps: ['uv', 'Python 3.12 and packages', 'Kokoro model'] })
  assert.deepEqual(L.stepsSeen(s, v('uv', 'ru')).steps, ['uv'])
  assert.deepEqual(L.stepsSeen(s, v('uv')).steps, ['uv'])
  assert.deepEqual(L.stepsSeen(s, L.installView({ phase: 'ready', voices: { en: true } })), { lang: null, steps: [] })
})

test('only progress changed: patched in place; anything else redraws', T, () => {
  const base = { type: 'state', settings: defaults(), tabsOn: 1, runtime: { phase: 'installing', installing: { lang: 'en', step: 'Kokoro model', done: 1, total: 9 } } }
  const more = { ...base, runtime: { ...base.runtime, installing: { ...base.runtime.installing, done: 5 } } }
  assert.equal(L.progressOnly(base, more), true)
  assert.equal(L.progressOnly(base, { ...more, tabsOn: 2 }), false)
  assert.equal(L.progressOnly(base, { ...more, runtime: { ...more.runtime, installing: { ...more.runtime.installing, step: 'Check' } } }), false)
  assert.equal(L.progressOnly(base, { ...base, runtime: { phase: 'ready', voices: { en: true } } }), false)
  assert.equal(L.progressOnly(null, base), false)
})

test("a voice option: its name, sex, and the accent for English only, from the pins", T, () => {
  const P = require('../lib/pins')
  const of = (lang, id) => L.voiceLabel(P.VOICES[lang].find((v) => v.id === id), lang)
  assert.equal(of('en', 'af_heart'), 'Heart (female, American)')
  assert.equal(of('en', 'bm_george'), 'George (male, British)')
  assert.equal(of('es', 'ef_dora'), 'Dora (female)')
  assert.equal(of('ru', 'xenia'), 'Xenia (female)')
  assert.equal(of('pt-br', 'pm_alex'), 'Alex (male)')
  for (const [lang, list] of Object.entries(P.VOICES)) {
    for (const v of list) assert.match(L.voiceLabel(v, lang), /^\S.* \((female|male)(, (American|British))?\)$/, lang + ' ' + v.id)
  }
  assert.equal(L.voiceLabel({ id: 'x_new' }, 'en'), 'x_new', 'an entry with no label or sex: its id only')
  assert.equal(L.voiceLabel({ label: 'Eve', sex: 'robot', accent: 'Martian' }, 'en'), 'Eve')
})

test('a language\'s row: Kokoro voices with the English install; Russian offers its own install on its own', T, () => {
  const ru = { code: 'ru', name: 'Russian', ownInstall: true }
  const es = { code: 'es', name: 'Spanish', ownInstall: false }
  const ready = (r) => ({ phase: 'ready', voices: { en: true, ru: r }, worker: 'up', player: 'afplay' })
  assert.deepEqual([L.languageRow(es, ready(false)).mode, L.languageRow(es, ready(false)).enabled], ['voice', true])
  assert.deepEqual([L.languageRow(es, { phase: 'missing' }).mode, L.languageRow(es, { phase: 'missing' }).enabled], ['voice', false])
  const offer = L.languageRow(ru, ready(false))
  assert.equal(offer.mode, 'install', 'no setting has to ask for Russian first')
  assert.match(offer.help, /1\.0 GB more/)
  assert.match(offer.help, /read by the English voice, which says "the Russian words"/)
  assert.match(offer.help, /non-commercial/)
  assert.deepEqual([L.languageRow(ru, ready(true)).mode, L.languageRow(ru, ready(true)).enabled], ['voice', true])
  assert.match(L.languageRow(ru, { phase: 'missing', voices: { en: false } }).help, /Install the English voices first/)
  assert.match(L.languageRow(ru, { phase: 'installing', installing: { lang: 'ru' }, voices: { en: true } }).help, /An install is running/)
  const stopped = L.languageRow(ru, { phase: 'error', error: 'no player', voices: { en: true, ru: false } })
  assert.equal(stopped.mode, 'later')
  assert.doesNotMatch(stopped.help, /English voices first/)
})

