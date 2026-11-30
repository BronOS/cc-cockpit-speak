'use strict'
// plugin.json as the app reads it: the fields Speak depends on, and the files it names exist.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const m = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'))
const T = { timeout: 5000 }

test('identity and entry', T, () => {
  assert.equal(m.id, 'bronos.speak')
  assert.equal(m.api, 1)
  assert.match(m.version, /^\d+\.\d+\.\d+$/)
  assert.ok(fs.existsSync(path.join(root, m.main)))
})

test('the tab switch: replies, Claude tabs only, the speaker icon', T, () => {
  assert.deepEqual(m.contributes.tabToggles, [{ id: 'speak', title: 'Read replies aloud', kinds: ['claude'], replies: true, icon: 'speaker' }])
  assert.equal(require('../lib/replies').TOGGLE, m.contributes.tabToggles[0].id)
})

test('the settings page is app-wide and exists; ccc speak is declared; inbox and calendar are used', T, () => {
  assert.deepEqual(m.contributes.settings.page.scopes, ['app'])
  assert.ok(fs.existsSync(path.join(root, m.contributes.settings.page.entry)))
  assert.equal(m.contributes.cli[0].name, 'speak')
  assert.ok(m.contributes.cli[0].summary.length <= 200 && m.contributes.cli[0].usage.length <= 500)
  assert.deepEqual(m.services, { uses: { inbox: 1, calendar: 1 } })
})
