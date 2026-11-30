'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const S = require('../lib/settings')

const T = { timeout: 5000 }
const VOICES = { en: [{ id: 'af_heart' }, { id: 'bm_george' }], ru: [{ id: 'xenia' }, { id: 'aidar' }] }

test('the defaults: Heart, Xenia, 1.05, Now, 2 minutes, translation off, not paused', T, () => {
  const d = S.defaults()
  assert.equal(d.enVoice, 'af_heart')
  assert.equal(d.ruVoice, 'xenia')
  assert.equal(d.speed, 1.05)
  assert.equal(d.paused, false)
  assert.deepEqual(d.inbox, { on: true, groups: ['now'] })
  assert.deepEqual(d.calendar, { on: true, lead: 2 })
  assert.deepEqual(d.autopilot, { on: true })
  assert.deepEqual(d.translate, { to: 'off', model: 'haiku', effort: 'default' })
  assert.deepEqual(S.check(d, { voices: VOICES }), { ok: true, value: d })
})

test('check refuses each bad field with a reason', T, () => {
  const bad = (patch) => S.check({ ...S.defaults(), ...patch }, { voices: VOICES })
  assert.match(bad({ enVoice: 'af_nobody' }).reason, /English voice/)
  assert.match(bad({ ruVoice: '../x' }).reason, /Russian voice/)
  assert.match(bad({ speed: 2 }).reason, /speed/)
  assert.match(bad({ speed: 'fast' }).reason, /speed/)
  assert.match(bad({ paused: 1 }).reason, /paused/)
  assert.match(bad({ inbox: { on: true, groups: ['now', 'now'] } }).reason, /repeat/)
  assert.match(bad({ inbox: { on: true, groups: ['a b'] } }).reason, /group ids/)
  assert.match(bad({ inbox: { on: true, groups: [], extra: 1 } }).reason, /inbox/)
  assert.match(bad({ calendar: { on: true, lead: 61 } }).reason, /lead time/)
  assert.match(bad({ calendar: { on: true, lead: 1.5 } }).reason, /lead time/)
  assert.match(bad({ translate: { to: 'de', model: 'haiku', effort: 'default' } }).reason, /translate into/)
  assert.match(bad({ translate: { to: 'ru', model: 'fable', effort: 'default' } }).reason, /model/)
  assert.match(bad({ translate: { to: 'ru', model: 'haiku', effort: 'max' } }).reason, /effort/)
  assert.match(S.check({ ...S.defaults(), extra: true }).reason, /exactly/)
  assert.match(S.check(null).reason, /object/)
  assert.match(S.check([]).reason, /object/)
})

test('the speed is kept on its 0.05 grid', T, () => {
  const r = S.check({ ...S.defaults(), speed: 1.1000000002 }, { voices: VOICES })
  assert.equal(r.value.speed, 1.1)
})

test('without a voice list any well-formed id passes (the runtime not up yet)', T, () => {
  assert.equal(S.check({ ...S.defaults(), enVoice: 'bf_emma' }).ok, true)
})

test('normalize keeps the good fields and defaults the rest; garbage is the defaults', T, () => {
  const n = S.normalize({ enVoice: 'bm_george', speed: 9, paused: true, inbox: { groups: ['rest'] }, translate: { to: 'ru', model: 'nope' } }, { voices: VOICES })
  assert.equal(n.enVoice, 'bm_george')
  assert.equal(n.speed, 1.05)
  assert.equal(n.paused, true)
  assert.deepEqual(n.inbox, { on: true, groups: ['rest'] })
  assert.deepEqual(n.translate, { to: 'ru', model: 'haiku', effort: 'default' })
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
