'use strict'
// lib/announce.js: Inbox `new` events and Calendar's upcoming meetings as sentences, the checks before a
// claim, the claim across windows and restarts, the 3-a-minute cap, the lead time and the old-claim cleanup;
// Autopilot's `started` events (said once, with the tab, never folded).
const test = require('node:test')
const assert = require('node:assert/strict')
const A = require('../lib/announce')

const NOW = Date.parse('2026-11-03T09:28:00Z')
const MIN = 60000
const T = { timeout: 5000 }

/** The app-wide store, shared by two announcers to play two windows; `increment` is atomic, as main's. */
function fakeStore() {
  const map = new Map()
  let refuse = false
  return {
    map,
    refuse: (v) => (refuse = v),
    async get(k) {
      return map.get(k)
    },
    async increment(k, by = 1) {
      if (refuse) throw new Error('store busy (test)')
      const v = (map.get(k) || 0) + by
      map.set(k, v)
      return v
    },
    async keys() {
      return [...map.keys()]
    },
    async delete(k) {
      map.delete(k)
    },
  }
}

/** Manual timers; `run(ms)` fires every pending timer of at most that delay, with a cap on rounds. */
function fakeTimers() {
  const list = new Map()
  let n = 0
  return {
    set(fn, ms) {
      list.set(++n, { fn, ms })
      return n
    },
    clear(id) {
      list.delete(id)
    },
    run(ms = 0) {
      let rounds = 0
      for (const [id, t] of [...list]) {
        if (t.ms > ms) continue
        if (++rounds > 50) throw new Error('timer loop')
        list.delete(id)
        t.fn()
      }
    },
    size: () => list.size,
  }
}

/** One window: a ctx whose `inbox` and `calendar` handles the test drives. */
function windowOf(store, o = {}) {
  const listeners = { inbox: [], calendar: [], autopilot: [] }
  const cal = { events: o.events || [], fail: null, calls: 0 }
  const handle = (name) => ({
    on(event, fn) {
      const l = { event, fn }
      listeners[name].push(l)
      return () => listeners[name].splice(listeners[name].indexOf(l), 1)
    },
    async upcoming(opts) {
      if (++cal.calls > 200) throw new Error('too many calls (test)')
      if (cal.fail) throw new Error(cal.fail)
      assert.deepEqual(opts, { count: 20, days: 1 })
      return structuredClone(cal.events)
    },
  })
  const logs = []
  const ctx = {
    appStorage: store,
    log: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]) },
    services: { use: (name) => (o.missing === name ? (() => { throw new Error(`no service ${name}`) })() : handle(name)) },
  }
  const clock = { t: o.t ?? NOW }
  const s = { paused: false, inbox: { on: true, groups: ['now'] }, calendar: { on: true, lead: 2 }, autopilot: { on: true }, voice: 'af_heart', ...(o.settings || {}) }
  const state = { settings: s, ready: o.ready ?? true }
  const said = []
  const timers = fakeTimers()
  const ann = A.createAnnouncer(ctx, { settings: () => state.settings, ready: () => state.ready, say: (x) => said.push(x), now: () => clock.t, timers })
  const emit = (name, event, data) => {
    for (const l of [...listeners[name]]) if (l.event === event) l.fn(structuredClone(data))
  }
  return { ann, ctx, clock, state, said, timers, cal, logs, listeners, emit, texts: () => said.map((x) => x.text) }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
}
const news = (id, o = {}) => ({ key: `bronos.mail:${id}:${id}-r1`, source: 'bronos.mail', sourceLabel: 'Mail', kind: 'mail', group: 'now', groupName: 'Now', title: `Subject ${id}`, from: 'Anna Petrova', line: null, time: NOW - MIN, mentionsMe: false, ...o })
const meeting = (o = {}) => ({ id: 'standup_1', title: 'Standup', start: NOW + 2 * MIN, end: NOW + 17 * MIN, allDay: false, response: 'accepted', meeting: true, ...o })

test('the sentences: source label, sender, the line else the title; no sender; one period', () => {
  assert.equal(A.inboxText(news('a', { line: 'the contract is signed' })), 'Mail from Anna Petrova: the contract is signed.')
  assert.equal(A.inboxText(news('a')), 'Mail from Anna Petrova: Subject a.')
  assert.equal(A.inboxText(news('a', { from: null, sourceLabel: 'Jira', title: 'APP-1 moved to Done' })), 'Jira: APP-1 moved to Done.')
  assert.equal(A.inboxText(news('a', { title: 'Are we on?' })), 'Mail from Anna Petrova: Are we on?')
  assert.equal(A.inboxText(news('a', { title: 'line\nbreak' })), 'Mail from Anna Petrova: line break.', 'control characters are spaces')
  assert.equal(A.meetingText('Standup', NOW + 2 * MIN, NOW), 'Standup in 2 minutes.')
  assert.equal(A.meetingText('Standup', NOW + MIN, NOW), 'Standup in 1 minute.')
  assert.equal(A.meetingText('Standup', NOW + 20000, NOW), 'Standup is starting.')
  assert.equal(A.meetingText('Standup', NOW - 3 * MIN, NOW), 'Standup started 3 minutes ago.')
  assert.equal(A.meetingText('', NOW, NOW), 'A meeting is starting.')
})

test('an Inbox item is said once across two windows and across a restart', T, async () => {
  const store = fakeStore()
  const w1 = windowOf(store)
  const w2 = windowOf(store)
  w1.emit('inbox', 'new', news('a', { line: 'the contract is signed' }))
  w2.emit('inbox', 'new', news('a'))
  await settle()
  assert.deepEqual([...w1.said, ...w2.said], [{ key: 'bronos.mail:a:a-r1', kind: 'inbox', text: 'Mail from Anna Petrova: the contract is signed.' }])
  w1.ann.dispose()
  const again = windowOf(store)
  again.emit('inbox', 'new', news('a'))
  await settle()
  assert.deepEqual(again.said, [], 'the claim is in the app-wide store')
  assert.ok([...store.map.keys()].every((k) => /^ann:2026-11-03:[a-f0-9]{16}$/.test(k)))
  for (const w of [w2, again]) w.ann.dispose()
})

test('the groups filter comes before the claim: a window that placed it elsewhere leaves it to the other', T, async () => {
  const store = fakeStore()
  const w1 = windowOf(store)
  const w2 = windowOf(store)
  w1.emit('inbox', 'new', news('a', { group: 'rest', groupName: 'Rest' }))
  await settle()
  assert.equal(store.map.size, 0)
  w2.emit('inbox', 'new', news('a'))
  await settle()
  assert.deepEqual(w2.texts(), ['Mail from Anna Petrova: Subject a.'])
  const picky = windowOf(store, { settings: { inbox: { on: true, groups: ['mail', 'chat'] } } })
  picky.emit('inbox', 'new', news('b', { group: 'mail' }))
  picky.emit('inbox', 'new', news('c', { group: 'now' }))
  await settle()
  assert.deepEqual(picky.said.map((x) => x.key), ['bronos.mail:b:b-r1'])
  for (const w of [w1, w2, picky]) w.ann.dispose()
})

test('off, paused or not ready: nothing said and nothing claimed; bad settings are off', T, async () => {
  const store = fakeStore()
  for (const o of [{ settings: { inbox: { on: false, groups: ['now'] } } }, { settings: { paused: true } }, { ready: false }]) {
    const w = windowOf(store, o)
    w.emit('inbox', 'new', news('a'))
    await settle()
    assert.deepEqual(w.said, [], JSON.stringify(o))
    w.ann.dispose()
  }
  assert.equal(store.map.size, 0)
  const bad = windowOf(store)
  bad.state.settings = { inbox: 'yes', calendar: { on: true, lead: 'soon' } }
  bad.emit('inbox', 'new', news('a'))
  await settle()
  assert.deepEqual(bad.said, [])
  assert.deepEqual(A.viewOf(undefined), { paused: false, inbox: { on: false, groups: ['now'] }, calendar: { on: false, lead: 2 }, autopilot: { on: false } })
  assert.deepEqual(A.viewOf({ autopilot: 'yes' }).autopilot, { on: false })
  assert.deepEqual(A.viewOf({ autopilot: { on: true } }).autopilot, { on: true })
  bad.state.settings = { inbox: { on: true, groups: ['now'] } }
  bad.emit('inbox', 'new', news('a'))
  bad.emit('inbox', 'new', { key: 5, time: NOW })
  bad.emit('inbox', 'new', null)
  bad.emit('inbox', 'new', news('huge', { time: 1e300 }))
  await settle()
  assert.deepEqual(bad.texts(), ['Mail from Anna Petrova: Subject a.'], 'a key not claimed before is still said')
  bad.ann.dispose()
})

const FOLD_AT = MIN + A.FOLD_MS

test('at most 3 Inbox sentences a minute, the rest folded into one "And N more in the Inbox." once the minute is over', T, async () => {
  const w = windowOf(fakeStore())
  for (const id of ['a', 'b', 'c', 'd', 'e']) w.emit('inbox', 'new', news(id))
  await settle()
  assert.equal(w.said.length, 3)
  w.timers.run(A.TICK_MS)
  await settle()
  assert.equal(w.said.length, 3, 'not before the minute is over')
  w.clock.t = NOW + FOLD_AT
  w.timers.run(FOLD_AT)
  await settle()
  assert.deepEqual(w.said.slice(3), [{ key: `fold:${NOW / MIN}`, kind: 'inbox', text: 'And 2 more in the Inbox.' }])
  w.emit('inbox', 'new', news('f'))
  await settle()
  assert.equal(w.texts().at(-1), 'Mail from Anna Petrova: Subject f.', 'the next minute has room again')
  w.ann.dispose()
})

test('a trickle within one minute gets one fold with the whole count, not one per straggler', T, async () => {
  const w = windowOf(fakeStore())
  for (const [i, id] of ['a', 'b', 'c', 'd', 'e', 'f'].entries()) {
    w.clock.t = NOW + i * 6000
    w.emit('inbox', 'new', news(id))
    await settle()
  }
  w.clock.t = NOW + FOLD_AT
  w.timers.run(FOLD_AT)
  await settle()
  assert.deepEqual(w.texts().slice(3), ['And 3 more in the Inbox.'])
  w.ann.dispose()
})

test('the cap is app-wide: two windows in one burst say 3 and one fold between them', T, async () => {
  const store = fakeStore()
  const w1 = windowOf(store)
  const w2 = windowOf(store)
  for (const id of ['a', 'b', 'c']) w1.emit('inbox', 'new', news(id))
  for (const id of ['d', 'e']) w2.emit('inbox', 'new', news(id))
  await settle()
  for (const w of [w1, w2]) {
    w.clock.t = NOW + FOLD_AT
    w.timers.run(FOLD_AT)
  }
  await settle()
  const all = [...w1.texts(), ...w2.texts()]
  assert.equal(all.filter((t) => t.startsWith('Mail')).length, 3)
  assert.deepEqual(all.filter((t) => t.startsWith('And')), ['And 2 more in the Inbox.'])
  for (const w of [w1, w2]) w.ann.dispose()
})

test('a meeting at the lead time: once, with the real time left; never more than 5 minutes after its start', T, async () => {
  const store = fakeStore()
  const w = windowOf(store, { events: [meeting()], t: NOW - MIN })
  w.timers.run(0)
  await settle()
  assert.deepEqual(w.said, [], 'three minutes before: not yet')
  w.clock.t = NOW
  w.timers.run(A.TICK_MS)
  await settle()
  assert.deepEqual(w.said, [{ key: `standup_1:${NOW + 2 * MIN}:2`, kind: 'calendar', text: 'Standup in 2 minutes.' }])
  w.clock.t = NOW + MIN
  w.timers.run(A.TICK_MS)
  w.emit('calendar', 'changed', {})
  await settle()
  assert.equal(w.said.length, 1, 'once per meeting and lead time')
  const other = windowOf(store, { events: [meeting()], t: NOW + 30000 })
  other.timers.run(0)
  await settle()
  assert.deepEqual(other.said, [], 'another window: claimed already')
  const late = windowOf(fakeStore(), { events: [meeting()], t: NOW + 5 * MIN })
  late.timers.run(0)
  await settle()
  assert.deepEqual(late.texts(), ['Standup started 3 minutes ago.'], 'a window opened late says the real time')
  const tooLate = windowOf(fakeStore(), { events: [meeting()], t: NOW + 7 * MIN })
  tooLate.timers.run(0)
  await settle()
  assert.deepEqual(tooLate.said, [])
  for (const x of [w, other, late, tooLate]) x.ann.dispose()
})

test('lead 0 is "is starting"; all-day, declined and non-meetings are skipped; no meeting field counts; a moved one again', T, async () => {
  const events = [
    meeting({ id: 'start0', title: 'Planning', start: NOW - 10000 }),
    meeting({ id: 'day', title: 'Company holiday', allDay: true, start: NOW - 9 * 3600000 }),
    meeting({ id: 'no', title: 'Offsite lunch', start: NOW, response: 'declined' }),
    meeting({ id: 'focus', title: 'Focus time', start: NOW, meeting: false }),
    { id: 'old', title: 'Old calendar', start: NOW, end: NOW + MIN, allDay: false, response: 'accepted' },
  ]
  const w = windowOf(fakeStore(), { events, settings: { calendar: { on: true, lead: 0 } } })
  w.clock.t = NOW - 15000
  w.timers.run(0)
  await settle()
  assert.deepEqual(w.said, [], 'lead 0: nothing before the start')
  w.clock.t = NOW
  await w.ann.checkCalendar()
  assert.deepEqual(w.texts(), ['Planning is starting.', 'Old calendar is starting.'])
  w.cal.events = [meeting({ id: 'start0', title: 'Planning', start: NOW + 10 * MIN })]
  w.clock.t = NOW + 10 * MIN
  await w.ann.checkCalendar()
  assert.deepEqual(w.texts().at(-1), 'Planning is starting.', 'moved: another start, another key')
  assert.equal(w.said.length, 3)
  w.ann.dispose()
})

test('Calendar missing or failing: said once in the log, nothing thrown; calendar off asks nothing', T, async () => {
  const w = windowOf(fakeStore())
  w.cal.fail = 'no enabled plugin in this project provides service "calendar"'
  w.timers.run(0)
  await settle()
  w.timers.run(A.TICK_MS)
  await settle()
  assert.equal(w.logs.filter((l) => /calendar/.test(l[1])).length, 1)
  w.ann.dispose()
  const off = windowOf(fakeStore(), { settings: { calendar: { on: false, lead: 2 } }, events: [meeting()] })
  off.timers.run(0)
  await settle()
  assert.equal(off.cal.calls, 0)
  off.ann.dispose()
  const none = windowOf(fakeStore(), { missing: 'inbox' })
  assert.ok(none.logs.some((l) => /announce: inbox/.test(l[1])))
  none.ann.dispose()
})

test('a store that refuses: this window says it on its own, warned once', T, async () => {
  const store = fakeStore()
  store.refuse(true)
  const w = windowOf(store)
  w.emit('inbox', 'new', news('a'))
  w.emit('inbox', 'new', news('b'))
  await settle()
  assert.equal(w.said.length, 2)
  assert.equal(w.logs.filter((l) => l[0] === 'warn').length, 1)
  w.emit('inbox', 'new', news('a'))
  await settle()
  assert.equal(w.said.length, 2, 'still once per key in this window')
  w.ann.dispose()
})

test('claims of days before yesterday are deleted; yesterday and today stay', T, async () => {
  const store = fakeStore()
  const old = A.storageKey('x', NOW - 3 * 86400000)
  const yesterday = A.storageKey('y', NOW - 86400000)
  store.map.set(old, 1)
  store.map.set(yesterday, 1)
  store.map.set('other:key', 1)
  const w = windowOf(store, { settings: { calendar: { on: false, lead: 2 } } })
  w.timers.run(0)
  await settle()
  assert.ok(!store.map.has(old), 'with Calendar off too')
  assert.ok(store.map.has(yesterday))
  assert.ok(store.map.has('other:key'), 'only its own keys')
  w.ann.dispose()
})

test('dispose: no timer left, unsubscribed, nothing said after', T, async () => {
  const w = windowOf(fakeStore())
  for (const id of ['a', 'b', 'c', 'd']) w.emit('inbox', 'new', news(id))
  await settle()
  assert.ok(w.timers.size() >= 2, 'a tick and a fold wait')
  w.ann.dispose()
  assert.equal(w.timers.size(), 0)
  assert.equal(w.listeners.inbox.length + w.listeners.calendar.length, 0)
  w.emit('inbox', 'new', news('e'))
  await settle()
  assert.equal(w.said.length, 3)
})

const started = (n, o = {}) => ({ key: `r00000000000${n}`, rule: 'project:deploy-failed', title: 'Deploy failed on www', source: 'bronos.mail', sourceLabel: 'Mail', tabId: `tab-${n}`, mode: 'investigate', time: NOW, ...o })

test('Autopilot: "Autopilot is on it: <title>.", one line, one period', () => {
  assert.equal(A.autopilotText(started(1)), 'Autopilot is on it: Deploy failed on www.')
  assert.equal(A.autopilotText(started(1, { title: 'Is the shop down?' })), 'Autopilot is on it: Is the shop down?')
  assert.equal(A.autopilotText(started(1, { title: 'two\nlines' })), 'Autopilot is on it: two lines.')
  assert.equal(A.autopilotText(started(1, { title: '' })), 'Autopilot is on it: a new item.')
  assert.equal(A.autopilotText(started(1, { title: 'x'.repeat(500) })).length, 'Autopilot is on it: '.length + 201)
})

test('Autopilot: said once across two windows, with its kind, key and tab', T, async () => {
  const store = fakeStore()
  const w1 = windowOf(store)
  const w2 = windowOf(store)
  w1.emit('autopilot', 'started', started(1))
  await settle()
  w2.emit('autopilot', 'started', started(1))
  w1.emit('autopilot', 'started', started(1))
  await settle()
  assert.deepEqual(w1.said, [{ key: 'ap:r000000000001', kind: 'autopilot', text: 'Autopilot is on it: Deploy failed on www.', tabId: 'tab-1' }])
  assert.deepEqual(w2.said, [])
  // Another run of the same item is another key: said again.
  w2.emit('autopilot', 'started', started(2))
  await settle()
  assert.deepEqual(w2.said.map((x) => x.tabId), ['tab-2'])
  // Inbox and meeting sentences carry no tabId.
  w1.emit('inbox', 'new', news('a'))
  await settle()
  assert.equal('tabId' in w1.said[1], false)
  for (const w of [w1, w2]) w.ann.dispose()
})

test('Autopilot is never folded: past the Inbox cap it is still said at once, and five in a row are five', T, async () => {
  const store = fakeStore()
  const w = windowOf(store)
  for (const id of ['a', 'b', 'c', 'd', 'e']) w.emit('inbox', 'new', news(id))
  await settle()
  assert.equal(w.said.length, 3, 'the Inbox cap holds two back')
  for (let n = 1; n <= 5; n++) w.emit('autopilot', 'started', started(n))
  await settle()
  assert.deepEqual(w.said.slice(3).map((x) => x.tabId), ['tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5'])
  w.ann.dispose()
})

test('Autopilot off, paused, not ready or a bad event: nothing said and nothing claimed', T, async () => {
  const store = fakeStore()
  const keys = () => [...store.map.keys()].filter((k) => !k.includes('cap'))
  const off = windowOf(store, { settings: { autopilot: { on: false } } })
  const missing = windowOf(store, { settings: { autopilot: undefined } })
  const paused = windowOf(store, { settings: { paused: true } })
  const notReady = windowOf(store, { ready: false })
  for (const w of [off, missing, paused, notReady]) w.emit('autopilot', 'started', started(1))
  await settle()
  for (const w of [off, missing, paused, notReady]) assert.deepEqual(w.said, [])
  assert.deepEqual(keys(), [], 'a window that would not say it claims nothing')
  const on = windowOf(store)
  for (const bad of [null, 'x', started(1, { key: '' }), started(1, { tabId: null }), started(1, { tabId: '' }), started(1, { time: 'soon' }), started(1, { time: 1e300 })]) on.emit('autopilot', 'started', bad)
  await settle()
  assert.deepEqual(on.said, [])
  assert.deepEqual(keys(), [])
  // The window that can say it still does (nobody burned the key).
  on.emit('autopilot', 'started', started(1))
  await settle()
  assert.equal(on.said.length, 1)
  for (const w of [off, missing, paused, notReady, on]) w.ann.dispose()
})

test('no Autopilot service: nothing thrown, the Inbox still said', T, async () => {
  const store = fakeStore()
  const w = windowOf(store, { missing: 'autopilot' })
  assert.equal(w.listeners.autopilot.length, 0)
  w.emit('inbox', 'new', news('a'))
  await settle()
  assert.equal(w.said.length, 1)
  w.ann.dispose()
})

test('dispose unsubscribes Autopilot too', T, async () => {
  const store = fakeStore()
  const w = windowOf(store)
  assert.equal(w.listeners.autopilot.length, 1)
  w.ann.dispose()
  assert.equal(w.listeners.autopilot.length, 0)
})
