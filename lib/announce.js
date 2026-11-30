'use strict'
// Inbox and Calendar announcements (README "When to speak"): an Inbox `new` event or a meeting coming
// up becomes one short sentence with a key, said once whatever the number of windows.
//
// - Inbox: the `inbox` service's `new` event (bronos.inbox). Every window's Inbox emits its own, each
//   placed by that window's rules, so the groups filter runs first: an item is said when any window puts
//   it in a picked group, and a window that put it elsewhere claims nothing.
// - Calendar: `calendar.upcoming()` re-read on its `changed` event and every 15 s (its reads cost no
//   Google call). One sentence per meeting and lead time, with the real time left: "in N minutes",
//   "is starting" within 30 s of the start, "started N minutes ago" up to 5 minutes after it. All-day,
//   declined and non-meeting events (focus time, other people's calendars) are skipped; a Calendar too
//   old to say `meeting` counts every event as one. A moved meeting has another start, so another key.
// - Order of the checks, for both: the kind switched on, Pause all, ready (voices installed, not server
//   mode), the groups filter (Inbox), then the claim. Nothing is claimed by a window that would not say
//   it, so a paused or not-ready window never burns a key another window could say.
// - The claim: `ctx.appStorage.increment(<key>) === 1` (main applies increments one at a time, so exactly
//   one window gets 1; the same rule as Calendar's reminders). Storage keys are
//   `ann:<UTC date>:<sha256 of the key, 16>` (the store's key rule; Chat ids hold `/`); the date is the
//   item's time or the meeting's start, so every window computes the same key, and days before
//   yesterday are deleted. A store that refuses: this window says it on its own (a repeat beats silence).
// - At most 3 Inbox sentences a minute per window; past that, the items are claimed (said as a count)
//   and one "And N more in the Inbox." follows after a short pause. Meetings are never folded.
// Text from the services is data: plain strings, cut, never markup.

const crypto = require('node:crypto')

const TICK_MS = 15000
const LATE_MS = 5 * 60000
const NOW_MS = 30000
const CAP = 3
const CAP_WINDOW_MS = 60000
const FOLD_MS = 5000
const DAY_MS = 86400000
const MAX_TEXT = 300
const KEY_RE = /^ann:(\d{4}-\d{2}-\d{2}):[a-f0-9]{16}$/

const str = (v, max = MAX_TEXT) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max) : '')
const utcDay = (t) => new Date(t).toISOString().slice(0, 10)

/** The store key of a sentence key, dated by `t` (the item's time, the meeting's start). */
function storageKey(key, t) {
  return `ann:${utcDay(t)}:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

/** A sentence ends once: a period unless it already ends with . ! ? or an ellipsis. */
const sentence = (s) => (/[.!?\u{2026}]$/u.test(s) ? s : `${s}.`)

/** "Mail from Anna Petrova: the contract is signed." / without a sender "Jira: APP-1 moved to Done." */
function inboxText(e) {
  const label = str(e.sourceLabel, 40) || 'Inbox'
  const what = str(e.line) || str(e.title)
  const from = str(e.from, 120)
  return sentence(`${label}${from ? ` from ${from}` : ''}: ${what}`)
}

const minutes = (n) => `${n} minute${n === 1 ? '' : 's'}`

/** "Standup in 2 minutes." / "Standup is starting." / "Standup started 3 minutes ago." */
function meetingText(title, start, t) {
  const name = str(title, 200) || 'A meeting'
  const left = start - t
  if (left > NOW_MS) return sentence(`${name} in ${minutes(Math.max(1, Math.round(left / 60000)))}`)
  if (left >= -NOW_MS) return sentence(`${name} is starting`)
  return sentence(`${name} started ${minutes(Math.max(1, Math.round(-left / 60000)))} ago`)
}

/** The meetings due now at `lead` minutes: `[{ key, start, text }]`. */
function dueMeetings(events, lead, t) {
  const out = []
  if (!Array.isArray(events)) return out
  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || ev.allDay === true || ev.response === 'declined' || ev.meeting === false) continue
    const id = str(ev.id, 200)
    if (!id || !Number.isFinite(ev.start)) continue
    if (t < ev.start - lead * 60000 || t >= ev.start + LATE_MS) continue
    out.push({ key: `${id}:${ev.start}:${lead}`, start: ev.start, text: meetingText(ev.title, ev.start, t) })
  }
  return out
}

/** The settings as announce.js reads them: anything missing or bad is off (lead 2, groups ['now']). */
function viewOf(raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const inbox = s.inbox && typeof s.inbox === 'object' ? s.inbox : {}
  const cal = s.calendar && typeof s.calendar === 'object' ? s.calendar : {}
  const lead = Number.isInteger(cal.lead) && cal.lead >= 0 && cal.lead <= 60 ? cal.lead : 2
  const groups = Array.isArray(inbox.groups) ? inbox.groups.filter((g) => typeof g === 'string') : ['now']
  return { paused: s.paused === true, inbox: { on: inbox.on === true, groups }, calendar: { on: cal.on === true, lead } }
}

/**
 * `opts`: `settings()` (re-read on every use), `ready()`, `say({ key, kind, text })` (fire and forget),
 * `now`, `timers` (`{ set(fn, ms), clear(t) }`), `log`. Returns `{ dispose(), checkCalendar() }`.
 */
function createAnnouncer(ctx, opts) {
  const now = opts.now || Date.now
  const timers = opts.timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) }
  const log = opts.log || ctx.log || { warn() {}, info() {} }
  const disposers = []
  let disposed = false
  /** Sentence keys this window already decided (claimed, or another window had them) -> their date. */
  const handled = new Map()
  /** When this window's last Inbox sentences went out (the cap). */
  const said = []
  let folded = 0
  let foldTimer = null
  let tickTimer = null
  let cleanedDay = null
  let storeWarned = false
  let calendarError = null
  let calendarBusy = false

  const settings = () => {
    try {
      return viewOf(opts.settings())
    } catch {
      return viewOf(null)
    }
  }
  const ready = () => {
    try {
      return opts.ready() === true
    } catch {
      return false
    }
  }
  function say(key, kind, text) {
    try {
      opts.say({ key, kind, text })
    } catch (e) {
      log.warn(`announce: say: ${e && e.message ? e.message : e}`)
    }
  }

  /** Whether this window says `key`: the one window whose increment answered 1 (or a refusing store). */
  async function claim(key, t) {
    if (handled.has(key)) return false
    handled.set(key, t)
    try {
      return (await ctx.appStorage.increment(storageKey(key, t))) === 1
    } catch (e) {
      if (!storeWarned) {
        storeWarned = true
        log.warn(`announce: the app-wide store refused (${e && e.message ? e.message : e}); this window announces on its own`)
      }
      return true
    }
  }

  /** Before each claim: stop the paths that would not say it. */
  const gate = (kind) => {
    const s = settings()
    return !disposed && s[kind].on && !s.paused && ready() ? s : null
  }

  async function onNew(e) {
    if (!e || typeof e !== 'object' || typeof e.key !== 'string' || !e.key || !Number.isFinite(e.time)) return
    const s = gate('inbox')
    if (!s || typeof e.group !== 'string' || !s.inbox.groups.includes(e.group)) return
    if (!(await claim(e.key, e.time)) || disposed) return
    const t = now()
    while (said.length && t - said[0] >= CAP_WINDOW_MS) said.shift()
    if (said.length < CAP) {
      said.push(t)
      say(e.key, 'inbox', inboxText(e))
      return
    }
    folded++
    if (foldTimer === null) foldTimer = timers.set(sayFolded, FOLD_MS)
  }

  function sayFolded() {
    foldTimer = null
    const n = folded
    folded = 0
    if (!n || disposed) return
    // Paused or not ready meanwhile: the items were claimed, so they stay unsaid, like the rest.
    if (!gate('inbox')) return
    say(`more:${now()}:${crypto.randomBytes(4).toString('hex')}`, 'inbox', `And ${n} more in the Inbox.`)
  }

  let calendar = null
  async function checkCalendar() {
    if (disposed || !calendar || calendarBusy) return
    const s = gate('calendar')
    if (!s) return
    calendarBusy = true
    try {
      let events
      try {
        events = await calendar.upcoming({ count: 20, days: 1 })
        calendarError = null
      } catch (e) {
        const m = e && e.message ? e.message : String(e)
        // No Calendar in this project is a state, said once until it changes.
        if (m !== calendarError) log.info(`announce: calendar: ${m}`)
        calendarError = m
        return
      }
      for (const d of dueMeetings(events, s.calendar.lead, now())) {
        if (disposed || !gate('calendar')) return
        if (await claim(d.key, d.start)) say(d.key, 'calendar', d.text)
      }
    } finally {
      calendarBusy = false
      void clean()
    }
  }

  /** Once a day: claims of days before yesterday leave the store, and the window's own memory. */
  async function clean() {
    const t = now()
    const today = utcDay(t)
    if (cleanedDay === today || disposed) return
    cleanedDay = today
    const cutoff = utcDay(t - DAY_MS)
    for (const [key, at] of [...handled]) if (utcDay(at) < cutoff) handled.delete(key)
    try {
      for (const k of await ctx.appStorage.keys()) {
        const m = KEY_RE.exec(k)
        if (m && m[1] < cutoff) await ctx.appStorage.delete(k)
      }
    } catch (e) {
      log.warn(`announce: cleaning old claims: ${e && e.message ? e.message : e}`)
    }
  }

  function tick() {
    tickTimer = null
    if (disposed) return
    void checkCalendar().finally(() => {
      if (!disposed) tickTimer = timers.set(tick, TICK_MS)
    })
  }

  const services = ctx.services
  const use = (name) => {
    try {
      return services && typeof services.use === 'function' ? services.use(name) : null
    } catch (e) {
      log.warn(`announce: ${name}: ${e && e.message ? e.message : e}`)
      return null
    }
  }
  const listen = (handle, event, fn) => {
    try {
      if (handle && typeof handle.on === 'function') disposers.push(handle.on(event, fn))
    } catch (e) {
      log.warn(`announce: ${event}: ${e && e.message ? e.message : e}`)
    }
  }
  const inbox = use('inbox')
  listen(inbox, 'new', (e) => void onNew(e).catch((err) => log.warn(`announce: inbox: ${err && err.message ? err.message : err}`)))
  calendar = use('calendar')
  listen(calendar, 'changed', () => void checkCalendar())
  tickTimer = timers.set(tick, 0)

  return {
    checkCalendar,
    dispose() {
      disposed = true
      if (tickTimer !== null) timers.clear(tickTimer)
      if (foldTimer !== null) timers.clear(foldTimer)
      tickTimer = foldTimer = null
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
    },
  }
}

module.exports = { createAnnouncer, inboxText, meetingText, dueMeetings, storageKey, viewOf, TICK_MS, CAP, FOLD_MS, LATE_MS }
