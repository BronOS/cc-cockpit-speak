'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const S = require('../lib/settings')

const T = { timeout: 5000 }
const VOICES = { en: [{ id: 'af_heart' }, { id: 'bm_george' }], ru: [{ id: 'xenia' }, { id: 'aidar' }] }
const ALL_VOICES = { ...VOICES, es: [{ id: 'ef_dora' }, { id: 'em_alex' }], fr: [{ id: 'ff_siwis' }], it: [{ id: 'if_sara' }, { id: 'im_nicola' }], 'pt-br': [{ id: 'pf_dora' }, { id: 'pm_alex' }], hi: [{ id: 'hf_alpha' }, { id: 'hm_omega' }] }

test('the defaults: Heart, Xenia, 1.05, Now, 2 minutes, not paused, no translate key', T, () => {
  const d = S.defaults()
  assert.equal(d.voices.en, 'af_heart')
  assert.equal(d.voices.ru, 'xenia')
  assert.equal(d.speed, 1.05)
  assert.equal(d.paused, false)
  assert.deepEqual(d.inbox, { on: true, groups: ['now'] })
  assert.deepEqual(d.calendar, { on: true, lead: 2 })
  assert.deepEqual(d.autopilot, { on: true })
  assert.equal('translate' in d, false)
  assert.deepEqual(Object.keys(d.voices), ['en', 'ru', 'es', 'fr', 'it', 'pt-br', 'hi'])
  assert.deepEqual(S.check(d, { voices: VOICES }), { ok: true, value: d })
})

test('check refuses each bad field with a reason', T, () => {
  const bad = (patch) => S.check({ ...S.defaults(), ...patch }, { voices: VOICES })
  const v = (patch) => bad({ voices: { ...S.defaults().voices, ...patch } })
  assert.match(v({ en: 'af_nobody' }).reason, /English voice/)
  assert.match(v({ ru: '../x' }).reason, /Russian voice/)
  assert.match(v({ ru: 'af_heart' }).reason, /Russian voice/, "another language's voice")
  assert.match(v({ de: 'x' }).reason, /one voice id per language/)
  assert.match(bad({ voices: null }).reason, /voices/)
  assert.match(bad({ speed: 2 }).reason, /speed/)
  assert.match(bad({ speed: 'fast' }).reason, /speed/)
  assert.match(bad({ paused: 1 }).reason, /paused/)
  assert.match(bad({ inbox: { on: true, groups: ['now', 'now'] } }).reason, /repeat/)
  assert.match(bad({ inbox: { on: true, groups: ['a b'] } }).reason, /group ids/)
  assert.match(bad({ inbox: { on: true, groups: [], extra: 1 } }).reason, /inbox/)
  assert.match(bad({ calendar: { on: true, lead: 61 } }).reason, /lead time/)
  assert.match(bad({ calendar: { on: true, lead: 1.5 } }).reason, /lead time/)
  assert.match(bad({ translate: { to: 'off', model: 'haiku', effort: 'default' } }).reason, /exactly/, 'a page saves no translate any more')
  assert.match(S.check({ ...S.defaults(), extra: true }).reason, /exactly/)
  assert.match(S.check(null).reason, /object/)
  assert.match(S.check([]).reason, /object/)
})

test('the speed is kept on its 0.05 grid', T, () => {
  const r = S.check({ ...S.defaults(), speed: 1.1000000002 }, { voices: VOICES })
  assert.equal(r.value.speed, 1.1)
})

test('without a voice list any well-formed id passes (the runtime not up yet)', T, () => {
  assert.equal(S.check({ ...S.defaults(), voices: { en: 'bf_emma', es: 'ef_dora' } }).ok, true)
})

test('normalize keeps the good fields and defaults the rest; garbage is the defaults', T, () => {
  const n = S.normalize({ voices: { en: 'bm_george' }, speed: 9, paused: true, inbox: { groups: ['rest'] }, translate: { to: 'ru', model: 'nope' } }, { voices: VOICES })
  assert.equal(n.voices.en, 'bm_george')
  assert.equal(n.speed, 1.05)
  assert.equal(n.paused, true)
  assert.deepEqual(n.inbox, { on: true, groups: ['rest'] })
  assert.equal('translate' in n, false)
  assert.deepEqual(S.normalize('x'), S.defaults())
  assert.deepEqual(S.normalize(undefined), S.defaults())
})

test('the announcer sees Pause all, the Inbox, meetings and Autopilot settings only, as a copy', T, () => {
  const s = { ...S.defaults(), paused: true }
  const v = S.announcerView(s)
  assert.deepEqual(v, { paused: true, inbox: { on: true, groups: ['now'] }, calendar: { on: true, lead: 2 }, autopilot: { on: true } })
  assert.equal(S.announcerView({ ...s, autopilot: { on: false } }).autopilot.on, false)
  v.inbox.groups.push('rest')
  assert.deepEqual(s.inbox.groups, ['now'])
})

test('load reads the store every time; a failing store is the defaults', T, async () => {
  const store = new Map()
  const app = { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) }
  assert.deepEqual(await S.load(app), S.defaults())
  await S.save(app, { ...S.defaults(), paused: true })
  assert.equal((await S.load(app)).paused, true)
  assert.deepEqual(await S.load({ get: async () => { throw new Error('gone') } }), S.defaults())
})

test('the Autopilot switch: checked on a save, a bad stored value is on (the default)', T, () => {
  const bad = (autopilot) => S.check({ ...S.defaults(), autopilot }, { voices: VOICES })
  for (const v of [undefined, null, true, {}, { on: 'yes' }, { on: true, extra: 1 }]) assert.equal(bad(v).ok, false, JSON.stringify(v))
  assert.match(bad({ on: 1 }).reason, /autopilot/)
  assert.deepEqual(S.check({ ...S.defaults(), autopilot: { on: false } }, { voices: VOICES }).value.autopilot, { on: false })
  assert.deepEqual(S.normalize({ autopilot: { on: false } }).autopilot, { on: false })
  assert.deepEqual(S.normalize({ autopilot: 'off' }).autopilot, { on: true })
  assert.deepEqual(S.normalize({ inbox: { on: false } }).autopilot, { on: true }, 'settings saved before the switch existed: on')
})

// What 0.1.2 stored (the settings page saved the whole object): every field but translate loads as saved, and the
// next save, normalize's value through check, has no translate key.
const SAVED_0_1_2 = {
  voices: { en: 'bm_george', ru: 'aidar', es: 'em_alex', fr: 'ff_siwis', it: 'im_nicola', 'pt-br': 'pm_alex', hi: 'hm_omega' },
  speed: 1.05,
  paused: true,
  inbox: { on: true, groups: ['now', 'rest'] },
  calendar: { on: false, lead: 5 },
  autopilot: { on: false },
  translate: { to: 'off', model: 'haiku', effort: 'default' },
}

for (const [name, record] of [
  ['translation off', SAVED_0_1_2],
  ['translation into Russian', { ...SAVED_0_1_2, translate: { to: 'ru', model: 'sonnet', effort: 'low' } }],
]) {
  test(`a 0.1.2 record with ${name} loads with its voices, speed and the rest; the next save drops translate`, T, async () => {
    const store = new Map([[S.KEY, structuredClone(record)]])
    const app = { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) }
    const n = await S.load(app, { voices: ALL_VOICES })
    const { translate, ...rest } = record
    assert.deepEqual(n, rest)
    const c = S.check(n, { voices: ALL_VOICES })
    assert.equal(c.ok, true, c.reason)
    await S.save(app, { ...c.value, paused: false })
    assert.equal('translate' in store.get(S.KEY), false)
    assert.deepEqual(store.get(S.KEY).voices, record.voices)
  })
}

test('an old record: enVoice and ruVoice become voices.en and voices.ru; voices wins where both are there', T, () => {
  const old = { enVoice: 'bm_george', ruVoice: 'aidar', speed: 1.1, paused: false, inbox: { on: true, groups: ['now'] }, calendar: { on: true, lead: 2 }, translate: { to: 'ru', model: 'haiku', effort: 'default' } }
  const n = S.normalize(old, { voices: VOICES })
  assert.equal(n.voices.en, 'bm_george')
  assert.equal(n.voices.ru, 'aidar')
  assert.equal('translate' in n, false)
  assert.equal(S.check(n, { voices: VOICES }).ok, true, 'the migrated record saves as it is')
  assert.equal(S.normalize({ ...old, voices: { en: 'af_heart' } }, { voices: VOICES }).voices.en, 'af_heart')
  assert.equal(S.normalize({ ...old, ruVoice: 'nobody' }, { voices: VOICES }).voices.ru, 'xenia')
})
