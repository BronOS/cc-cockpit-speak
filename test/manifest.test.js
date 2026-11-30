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
  assert.deepEqual(m.services, { uses: { inbox: 1, calendar: 1, autopilot: 1 } })
})

test("every window's Claude tabs are declared (Go to tab greys out a closed one)", T, () => {
  assert.deepEqual(m.access, { sessions: 'all-windows' })
})

test('the Speak panel: its page, icon and header icons exist, and its pages load the SDK by a relative URL', T, () => {
  const p = m.contributes.panels
  assert.equal(p.length, 1)
  assert.equal(p[0].id, 'recent')
  assert.equal(p[0].title, 'Speak')
  assert.ok(['left', 'right', 'bottom'].includes(p[0].defaultZone))
  for (const f of [p[0].entry, p[0].icon, 'icons/pause.svg', 'icons/play.svg']) assert.ok(fs.existsSync(path.join(root, f)), f)
  for (const page of [p[0].entry, m.contributes.settings.page.entry]) {
    const html = fs.readFileSync(path.join(root, page), 'utf8')
    const depth = page.split('/').length - 1
    assert.ok(html.includes('<script src="' + '../'.repeat(depth) + '__sdk/panel.js"></script>'), page)
    assert.ok(!/(src|href)="\//.test(html), page + ': no root-absolute URL')
  }
})
