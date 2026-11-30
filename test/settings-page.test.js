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
