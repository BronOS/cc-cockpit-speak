'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const R = require('../lib/recent')
const P = require('../panels/recent/logic')

const T = { timeout: 5000 }

test('labels: a reply names project and tab, capped; an announcement is its sentence', T, () => {
  assert.equal(R.labelFor({ kind: 'reply', project: 'cc-cockpit', tab: 'speak-team' }), 'Reply · cc-cockpit / speak-team')
  assert.equal(R.labelFor({ kind: 'reply', project: 'cc-cockpit', tab: '' }), 'Reply · cc-cockpit')
  assert.equal(R.labelFor({ kind: 'reply' }), 'Reply')
  assert.equal(R.labelFor({ kind: 'reply', project: 'p', tab: 'a\u{202E}b\x1bc\n d' }), 'Reply · p / ab c d')
  assert.ok(R.labelFor({ kind: 'reply', project: 'p'.repeat(200), tab: 't'.repeat(200) }).length <= R.MAX_LABEL)
  assert.equal(R.labelFor({ kind: 'calendar', text: 'Standup in 2 minutes.' }), 'Standup in 2 minutes.')
  assert.equal(R.labelFor({ kind: 'inbox', text: '' }), 'Inbox')
  assert.equal(R.projectName('/Users/x/Projects/cc-cockpit/'), 'cc-cockpit')
  assert.equal(R.tabName({ name: 'mine', title: 'claude' }), 'mine')
  assert.equal(R.tabName({ name: ' ', title: 'claude' }), 'claude')
  assert.equal(R.tabName(null), '')
})

test('the full text keeps its paragraphs, without control or format characters', T, () => {
  assert.equal(R.body('a\r\nb\x07c\n\n\n\nd\u{200B}e', 1000), 'a\nb c\n\nde')
  assert.equal(R.body('x'.repeat(50), 10).length, 10)
})

test('playing events: checked fields only, piece within pieces', T, () => {
  assert.deepEqual(R.playing({ id: 'a', playing: true, piece: 3, pieces: 8, leftMs: 40000, tabId: 't', extra: 1 }), { id: 'a', playing: true, tabId: 't', piece: 3, pieces: 8, leftMs: 40000 })
  assert.deepEqual(R.playing({ id: 'a', playing: true, piece: 9, pieces: 8 }), { id: 'a', playing: true })
  assert.equal(R.playing({ id: 'a' }), null)
  assert.equal(R.playing({ id: '', playing: true }), null)
  assert.equal(R.playing('x'), null)
})

test('knownId: listed or playing only', T, () => {
  const list = [{ id: 'a' }]
  assert.equal(R.knownId({ id: 'a' }, list, null), 'a')
  assert.equal(R.knownId({ id: 'p' }, list, { id: 'p' }), 'p')
  assert.equal(R.knownId({ id: 'b' }, list, null), null)
  assert.equal(R.knownId({ id: 1 }, list, null), null)
  assert.equal(R.knownId(null, list, null), null)
})

test('panel rows: a reply shows the start of what was said, an announcement its kind; stopped is marked', T, () => {
  const at = Date.UTC(2026, 10, 29, 10, 41)
  assert.deepEqual(P.rowView({ kind: 'inbox', label: 'Mail from Anna.', text: 'Mail from Anna.', lang: 'en', at }, 'UTC'), { title: 'Mail from Anna.', badge: null, meta: 'Inbox · 10:41' })
  assert.deepEqual(P.rowView({ kind: 'calendar', label: 'Standup in 2 minutes.', text: '', lang: 'en', at, result: 'stopped' }, 'UTC'), { title: 'Standup in 2 minutes.', badge: null, meta: 'Meeting · 10:41 · stopped' })
  const r = P.rowView({ kind: 'reply', label: 'Reply · p / t', text: 'Сборка началась: все четыре разработчика получили задания и пишут код.', lang: 'ru', at }, 'UTC')
  assert.equal(r.badge, 'ru')
  assert.match(r.meta, /^Сборка началась: .*… · 10:41$/)
  assert.equal(P.timeText(0), '')
})

test('a row said in another language than English keeps its language and shows it as a badge', T, () => {
  assert.equal(R.item({ id: 'a', kind: 'reply', text: 't', lang: 'pt-br' }).lang, 'pt-br')
  assert.equal(R.item({ id: 'a', kind: 'reply', text: 't', lang: 'de' }).lang, 'en')
  assert.equal(P.rowView({ kind: 'reply', label: 'x', text: 't', lang: 'es', at: 0 }, 'UTC').badge, 'es')
  assert.equal(P.rowView({ kind: 'reply', label: 'x', text: 't', lang: 'en', at: 0 }, 'UTC').badge, null)
})

test('an Autopilot row: its sentence, "Autopilot" and the time', T, () => {
  const at = Date.UTC(2026, 10, 29, 11, 2)
  assert.deepEqual(P.rowView({ kind: 'autopilot', label: 'Autopilot is on it: Deploy failed on www.', text: 'x', lang: 'en', at }, 'UTC'), { title: 'Autopilot is on it: Deploy failed on www.', badge: null, meta: 'Autopilot · 11:02' })
  assert.equal(R.item({ id: 'a', kind: 'autopilot', text: 't', tabId: 'ap1' }).tabId, 'ap1')
  assert.equal(R.labelFor({ kind: 'autopilot', text: '' }), 'Autopilot')
})

test('the card: piece n of m, the bar, and the time left counting down between events', T, () => {
  const v = P.cardView({ id: 'a', label: 'Reply · p / t', text: 'x', kind: 'reply', piece: 3, pieces: 8, leftMs: 40000 })
  assert.deepEqual(v, { title: 'Reply · p / t', text: 'x', kind: 'reply', piece: 'piece 3 of 8', percent: 38, left: 'about 40 s left' })
  assert.equal(P.cardView({ id: 'a', leftMs: 40000 }, 33000).left, 'about 7 s left')
  assert.equal(P.cardView({ id: 'a' }).percent, null)
  assert.equal(P.cardView({ id: 'a' }).title, 'Playing')
  assert.equal(P.leftText(150000), 'about 3 min left')
  assert.equal(P.leftText(41000), 'about 45 s left')
  assert.equal(P.leftText(500), 'almost done')
  assert.equal(P.leftText(undefined), null)
})

test('the list under the card leaves out the item the card shows', T, () => {
  const recent = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(P.listed({ recent, now: { id: 'a' } }), [{ id: 'b' }])
  assert.deepEqual(P.listed({ recent, now: null }), recent)
  assert.deepEqual(P.listed(null), [])
})

test('Go to tab: open, closed (disabled), none for an announcement', T, () => {
  assert.deepEqual(P.gotoView({ tab: 'open' }), { disabled: false, title: 'Go to tab' })
  assert.deepEqual(P.gotoView({ tab: 'closed' }), { disabled: true, title: 'This tab is closed' })
  assert.equal(P.gotoView({ tab: null }), null)
  assert.equal(P.gotoView({}), null)
})

test('the notice: server mode, not installed, installing; none when ready', T, () => {
  assert.deepEqual(P.notice({ serverMode: true }), { text: 'Speak works in the desktop app only.', settings: false })
  assert.deepEqual(P.notice({ ready: false, unavailable: 'Install the voices first (Settings › Plugins › Speak)' }), { text: 'Install the voices first.', settings: true })
  assert.deepEqual(P.notice({ ready: false, installing: { lang: 'ru', step: 'Silero model', done: 1, total: 4 } }), { text: 'Installing the Russian voices: Silero model, 25%.', settings: true })
  assert.deepEqual(P.notice({ ready: false, unavailable: 'Speak: the worker failed.' }), { text: 'Speak: the worker failed.', settings: true })
  assert.equal(P.notice({ ready: true }), null)
})

test('a label or text cut at an emoji drops the whole emoji, never half of it', () => {
  const smile = String.fromCodePoint(0x1f600)
  const isLone = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = s.charCodeAt(i + 1)
        if (!(d >= 0xdc00 && d <= 0xdfff)) return true
        i++
      } else if (c >= 0xdc00 && c <= 0xdfff) return true
    }
    return false
  }
  // The cut lands on the emoji's first half: plain() keeps n - 1 units, then an ellipsis.
  const label = 'x'.repeat(R.MAX_LABEL - 2) + smile + 'more'
  assert.ok(!isLone(R.plain(label, R.MAX_LABEL)))
  assert.ok(!isLone(R.body('y'.repeat(98) + smile + 'more', 100)))
})
