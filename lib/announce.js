'use strict'
// Inbox and Calendar announcements (README "When to speak"): an Inbox `new` event or a meeting coming
// up becomes one short sentence with a key, said once whatever the number of windows.
//
// - Inbox: the `inbox` service's `new` event (bronos.inbox). Every window's Inbox emits its own, each
//   placed by that window's rules, so the groups filter runs first: an item is said when any window puts
//   it in a picked group, and a window that put it elsewhere claims nothing.
// - Calendar: `calendar.upcoming()` and `calendar.day()` re-read on its `changed` event and every 15 s
//   (its reads cost no Google call), each within 10 s. Both, because `upcoming` answers at most 20 events
//   soonest-first counting the ones still running (all-day chips, other calendars), which can push the
//   person's meeting out before the `meeting` filter; `day` has the whole day (up to 100), `upcoming`
//   the hours past midnight. One sentence per meeting and lead time, with the real time left: "in N minutes",
//   "is starting" within 30 s of the start, "started N minutes ago" up to 5 minutes after it. All-day,
//   declined and non-meeting events (focus time, other people's calendars) are skipped; a Calendar too
//   old to say `meeting` counts every event as one. A moved meeting has another start, so another key.
// - Autopilot: the `autopilot` service's `started` event (bronos.autopilot), sent once a rule opened a
//   Claude tab for an item: "Autopilot is on it: <title>.", with the tab's id so the panel can go there.
//   Autopilot's own app-wide claim makes one window open an item; the key `ap:<run id>` is claimed like
//   the others anyway. Never folded: Autopilot is rate-limited itself, and each sentence names a tab.
// - Order of the checks, for all of them: the kind switched on, Pause all, ready (voices installed, not server
//   mode), the groups filter (Inbox), then the claim. Nothing is claimed by a window that would not say
//   it, so a paused or not-ready window never burns a key another window could say.
// - The claim: `ctx.appStorage.increment(<key>) === 1` (main applies increments one at a time, so exactly
//   one window gets 1; the same rule as Calendar's reminders). Storage keys are
//   `ann:<UTC date>:<sha256 of the key, 16>` (the store's key rule; Chat ids hold `/`); the date is the
//   item's time or the meeting's start, so every window computes the same key, and days before
//   yesterday are deleted. A store that refuses: this window says it on its own (a repeat beats silence).
// - At most 3 Inbox sentences a minute for the whole app: after its claim, an item takes a number in the
//   minute's counter (another app-wide increment), and past 3 it is said only as a count: one "And N more
//   in the Inbox." once that minute is over, said by the one window that claims the fold, with the
//   minute's total. Meetings are never folded (a reminder lost under a burst of mail would be worse).
//   The order is a deliberate one: an item is claimed before the cap, so a folded item is said once, as
//   part of the count, and never again by a window with room left.
// Text from the services is data: plain strings, cut, never markup.

const crypto = require('node:crypto')

const TICK_MS = 15000
const LATE_MS = 5 * 60000
const NOW_MS = 30000
const CAP = 3
const CAP_WINDOW_MS = 60000
// A Calendar read that does not answer in this long fails (a hung one would stop the ticks: reminders and
// the cleanup with them).
const CALL_MS = 10000
const FOLD_MS = 5000
const DAY_MS = 86400000
const MAX_TEXT = 300
const KEY_RE = /^ann:(\d{4}-\d{2}-\d{2}):[a-f0-9]{16}$/

// A time `new Date` can turn into a day: a finite but huge number would throw in toISOString.
const okTime = (t) => Number.isFinite(t) && t > 0 && t < 8.64e15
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
    if (!id || !okTime(ev.start)) continue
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
  const ap = s.autopilot && typeof s.autopilot === 'object' ? s.autopilot : {}
  const lead = Number.isInteger(cal.lead) && cal.lead >= 0 && cal.lead <= 60 ? cal.lead : 2
  const groups = Array.isArray(inbox.groups) ? inbox.groups.filter((g) => typeof g === 'string') : ['now']
  return { paused: s.paused === true, inbox: { on: inbox.on === true, groups }, calendar: { on: cal.on === true, lead }, autopilot: { on: ap.on === true } }
}

/** "Autopilot is on it: Deploy failed on www." */
function autopilotText(e) {
  return sentence(`Autopilot is on it: ${str(e.title, 200) || 'a new item'}`)
}

/**
 * `opts`: `settings()` (re-read on every use), `ready()`, `say({ key, kind, text, tabId? })` (fire and forget;
 * `tabId` on an Autopilot sentence only),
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
  /** minute -> how many Inbox items this window counted in it (the cap when the store refuses). */
  const local = new Map()
  /** minute -> the fold timer this window set for it. */
  const folds = new Map()
  let tickTimer = null
  let cleanedDay = null
  let storeWarned = false
  let calendarError = null
  let calendarBusy = false
  /** The time limits of Calendar reads in flight (cleared at dispose). */
  const callTimers = new Set()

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
  function say(key, kind, text, extra) {
    try {
      opts.say({ key, kind, text, ...extra })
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
    if (!e || typeof e !== 'object' || typeof e.key !== 'string' || !e.key || !okTime(e.time)) return
    const s = gate('inbox')
    if (!s || typeof e.group !== 'string' || !s.inbox.groups.includes(e.group)) return
    if (!(await claim(e.key, e.time)) || disposed) return
    const minute = Math.floor(now() / CAP_WINDOW_MS)
    const mine = (local.get(minute) || 0) + 1
    local.set(minute, mine)
    let n = mine
    try {
      n = await ctx.appStorage.increment(capKey(minute))
    } catch {}
    if (disposed) return
    if (n <= CAP) {
      say(e.key, 'inbox', inboxText(e))
      return
    }
    if (!folds.has(minute)) folds.set(minute, timers.set(() => void sayFolded(minute), Math.max(0, (minute + 1) * CAP_WINDOW_MS + FOLD_MS - now())))
  }

  /** Autopilot opened a tab for an item: said by one window, with the tab, never folded. */
  async function onStarted(e) {
    if (!e || typeof e !== 'object' || typeof e.key !== 'string' || !e.key || typeof e.tabId !== 'string' || !e.tabId || !okTime(e.time)) return
    if (!gate('autopilot')) return
    const key = `ap:${e.key}`
    if (!(await claim(key, e.time)) || disposed) return
    say(key, 'autopilot', autopilotText(e), { tabId: e.tabId })
  }

  /** The counter of one minute, dated by it (so the daily cleanup deletes it too). */
  const capKey = (minute) => storageKey(`cap:${minute}`, minute * CAP_WINDOW_MS)

  /** Once the minute is over: one window says how many it held back, all windows counted. */
  async function sayFolded(minute) {
    folds.delete(minute)
    for (const m of [...local.keys()]) if (m < minute) local.delete(m)
    // Paused or not ready meanwhile: the items were claimed, so they stay unsaid, like the rest.
    if (disposed || !gate('inbox')) return
    const key = `fold:${minute}`
    if (!(await claim(key, minute * CAP_WINDOW_MS)) || disposed) return
    let total = null
    try {
      total = await ctx.appStorage.get(capKey(minute))
    } catch {}
    const n = (Number.isInteger(total) ? total : local.get(minute) || 0) - CAP
    if (n > 0) say(key, 'inbox', `And ${n} more in the Inbox.`)
  }

  let calendar = null
  /** `p`, or a rejection after CALL_MS. */
  function limited(p) {
    return new Promise((resolve, reject) => {
      const t = timers.set(() => {
        callTimers.delete(t)
        reject(new Error(`no answer in ${CALL_MS / 1000} s`))
      }, CALL_MS)
      callTimers.add(t)
      const done = (fn) => (v) => {
        callTimers.delete(t)
        timers.clear(t)
        fn(v)
      }
      Promise.resolve()
        .then(p)
        .then(done(resolve), done(reject))
    })
  }

  /** The events to check: `upcoming` and today's `day` together, once each. Throws when both fail. */
  async function readCalendar() {
    const [up, today] = await Promise.allSettled([limited(() => calendar.upcoming({ count: 20, days: 1 })), limited(() => calendar.day({}))])
    if (up.status === 'rejected' && today.status === 'rejected') throw up.reason
    const seen = new Set()
    const out = []
    const lists = [up.status === 'fulfilled' ? up.value : null, today.status === 'fulfilled' && today.value ? today.value.events : null]
    for (const list of lists) {
      if (!Array.isArray(list)) continue
      for (const ev of list) {
        const k = ev && typeof ev === 'object' ? `${ev.id}:${ev.start}` : null
        if (k === null || seen.has(k)) continue
        seen.add(k)
        out.push(ev)
      }
    }
    return out
  }

  async function checkCalendar() {
    if (disposed || !calendar || calendarBusy) return
    const s = gate('calendar')
    if (!s) return
    calendarBusy = true
    try {
      let events
      try {
        events = await readCalendar()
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
        // Disposed while the claim was on its way: claimed, but this window says nothing any more.
        if ((await claim(d.key, d.start)) && !disposed) say(d.key, 'calendar', d.text)
      }
    } finally {
      calendarBusy = false
    }
  }

  /** Once a day: claims of days before yesterday leave the store, and the window's own memory. */
  async function clean() {
    const t = now()
    const today = utcDay(t)
    if (cleanedDay === today || disposed) return
    cleanedDay = today
    const cutoff = utcDay(t - DAY_MS)
    try {
      for (const [key, at] of [...handled]) if (utcDay(at) < cutoff) handled.delete(key)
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
    // Every tick, whatever is switched on: with Calendar off the Inbox claims still need deleting.
    void clean()
    // The cap's own counts: this minute and the one before (its fold is said 5 s into this one).
    const minute = Math.floor(now() / CAP_WINDOW_MS)
    for (const m of [...local.keys()]) if (m < minute - 1 && !folds.has(m)) local.delete(m)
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
  // Autopilot missing (not installed, or an app without its service): the handle never fires; nothing said.
  const autopilot = use('autopilot')
  listen(autopilot, 'started', (e) => void onStarted(e).catch((err) => log.warn(`announce: autopilot: ${err && err.message ? err.message : err}`)))
  calendar = use('calendar')
  listen(calendar, 'changed', () => void checkCalendar())
  tickTimer = timers.set(tick, 0)

  return {
    checkCalendar,
    /** For tests: what this window keeps in memory. */
    size: () => ({ local: local.size, folds: folds.size, handled: handled.size, calls: callTimers.size }),
    dispose() {
      disposed = true
      if (tickTimer !== null) timers.clear(tickTimer)
      tickTimer = null
      for (const t of callTimers) timers.clear(t)
      callTimers.clear()
      for (const t of folds.values()) timers.clear(t)
      folds.clear()
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
    },
  }
}

module.exports = { createAnnouncer, inboxText, meetingText, autopilotText, dueMeetings, storageKey, viewOf, TICK_MS, CAP, FOLD_MS, LATE_MS }
