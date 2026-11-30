'use strict'
// Speak's settings: app-wide (one voice process, one person), edited on the settings page and kept in one
// ctx.appStorage key. The page has no settings API of its own (the app's form is for schema fields), so this
// module is the one validator: check() for a save from the page (untrusted: refuses with the reason), normalize()
// for what is stored (an older or hand-made value: each bad field falls back to its default, never a throw).
// appStorage has no change event, so callers read it again on every use (load), never keep a copy for long.

const { MODELS, EFFORTS, DEFAULT_MODEL, DEFAULT_EFFORT } = require('./translate')

const KEY = 'settings'
const SPEED = { min: 0.8, max: 1.4, step: 0.05 }
const LEAD = { min: 0, max: 60 }
const MAX_GROUPS = 32
const GROUP_ID = /^[A-Za-z0-9._:-]{1,64}$/
const VOICE_ID = /^[a-z][a-z0-9_]{0,31}$/
const TRANSLATE_TO = ['off', 'ru']

/** The defaults: Heart (English), Xenia (Russian), 1.05 (the prototype's pace), Now, 2 minutes, no translation. */
function defaults() {
  return {
    enVoice: 'af_heart',
    ruVoice: 'xenia',
    speed: 1.05,
    paused: false,
    inbox: { on: true, groups: ['now'] },
    calendar: { on: true, lead: 2 },
    autopilot: { on: true },
    translate: { to: 'off', model: DEFAULT_MODEL, effort: DEFAULT_EFFORT },
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const onlyKeys = (o, keys) => Object.keys(o).every((k) => keys.includes(k))

/** A voice id: one of the installed list when there is one, else the id's shape (the page offers the list). */
function voiceOk(id, list) {
  if (typeof id !== 'string' || !VOICE_ID.test(id)) return false
  return !Array.isArray(list) || list.length === 0 || list.some((v) => v && v.id === id)
}

/** The speed on its 0.05 grid (the slider's step), so 1.0500000001 is stored as 1.05. */
const onGrid = (n) => Math.round(n / SPEED.step) * SPEED.step
const round2 = (n) => Math.round(n * 100) / 100

/**
 * A save from the page: the whole settings object, every field checked. voices: { en, ru } lists of
 * { id } (the runtime's), to check the voice picks against.
 */
function check(raw, { voices = {} } = {}) {
  const no = (reason) => ({ ok: false, reason })
  if (!isObject(raw)) return no('settings must be an object')
  const top = ['enVoice', 'ruVoice', 'speed', 'paused', 'inbox', 'calendar', 'autopilot', 'translate']
  if (!onlyKeys(raw, top) || !top.every((k) => k in raw)) return no('settings must have exactly: ' + top.join(', '))
  if (!voiceOk(raw.enVoice, voices.en)) return no('unknown English voice')
  if (!voiceOk(raw.ruVoice, voices.ru)) return no('unknown Russian voice')
  if (typeof raw.speed !== 'number' || !Number.isFinite(raw.speed) || raw.speed < SPEED.min - 1e-9 || raw.speed > SPEED.max + 1e-9) {
    return no('speed must be from ' + SPEED.min + ' to ' + SPEED.max)
  }
  if (typeof raw.paused !== 'boolean') return no('paused must be true or false')
  const ib = raw.inbox
  if (!isObject(ib) || !onlyKeys(ib, ['on', 'groups']) || typeof ib.on !== 'boolean' || !Array.isArray(ib.groups)) {
    return no('inbox must be { on, groups }')
  }
  if (ib.groups.length > MAX_GROUPS || !ib.groups.every((g) => typeof g === 'string' && GROUP_ID.test(g))) {
    return no('inbox groups must be at most ' + MAX_GROUPS + ' group ids')
  }
  if (new Set(ib.groups).size !== ib.groups.length) return no('inbox groups repeat')
  const cal = raw.calendar
  if (!isObject(cal) || !onlyKeys(cal, ['on', 'lead']) || typeof cal.on !== 'boolean') return no('calendar must be { on, lead }')
  if (!Number.isInteger(cal.lead) || cal.lead < LEAD.min || cal.lead > LEAD.max) {
    return no('the lead time must be a whole number of minutes from ' + LEAD.min + ' to ' + LEAD.max)
  }
  const ap = raw.autopilot
  if (!isObject(ap) || !onlyKeys(ap, ['on']) || typeof ap.on !== 'boolean') return no('autopilot must be { on }')
  const tr = raw.translate
  if (!isObject(tr) || !onlyKeys(tr, ['to', 'model', 'effort'])) return no('translate must be { to, model, effort }')
  if (!TRANSLATE_TO.includes(tr.to)) return no('translate into must be one of ' + TRANSLATE_TO.join(', '))
  if (!MODELS.includes(tr.model)) return no('model must be one of ' + MODELS.join(', '))
  if (!EFFORTS.includes(tr.effort)) return no('effort must be one of ' + EFFORTS.join(', '))
  return {
    ok: true,
    value: {
      enVoice: raw.enVoice,
      ruVoice: raw.ruVoice,
      speed: round2(onGrid(raw.speed)),
      paused: raw.paused,
      inbox: { on: ib.on, groups: [...ib.groups] },
      calendar: { on: cal.on, lead: cal.lead },
      autopilot: { on: ap.on },
      translate: { to: tr.to, model: tr.model, effort: tr.effort },
    },
  }
}

/** A stored value as settings: each field that does not pass on its own takes its default. */
function normalize(raw, { voices = {} } = {}) {
  const d = defaults()
  if (!isObject(raw)) return d
  const out = d
  if (voiceOk(raw.enVoice, voices.en)) out.enVoice = raw.enVoice
  if (voiceOk(raw.ruVoice, voices.ru)) out.ruVoice = raw.ruVoice
  if (typeof raw.speed === 'number' && raw.speed >= SPEED.min - 1e-9 && raw.speed <= SPEED.max + 1e-9) out.speed = round2(onGrid(raw.speed))
  if (typeof raw.paused === 'boolean') out.paused = raw.paused
  if (isObject(raw.inbox)) {
    if (typeof raw.inbox.on === 'boolean') out.inbox.on = raw.inbox.on
    const g = raw.inbox.groups
    if (Array.isArray(g) && g.length <= MAX_GROUPS && g.every((x) => typeof x === 'string' && GROUP_ID.test(x))) {
      out.inbox.groups = [...new Set(g)]
    }
  }
  if (isObject(raw.calendar)) {
    if (typeof raw.calendar.on === 'boolean') out.calendar.on = raw.calendar.on
    const l = raw.calendar.lead
    if (Number.isInteger(l) && l >= LEAD.min && l <= LEAD.max) out.calendar.lead = l
  }
  if (isObject(raw.autopilot) && typeof raw.autopilot.on === 'boolean') out.autopilot.on = raw.autopilot.on
  if (isObject(raw.translate)) {
    const t = raw.translate
    if (TRANSLATE_TO.includes(t.to)) out.translate.to = t.to
    if (MODELS.includes(t.model)) out.translate.model = t.model
    if (EFFORTS.includes(t.effort)) out.translate.effort = t.effort
  }
  return out
}

/** The stored settings, read now (another window may have saved since). A failed read is the defaults. */
async function load(appStorage, opts) {
  try {
    return normalize(await appStorage.get(KEY), opts)
  } catch {
    return defaults()
  }
}

/**
 * What lib/announce.js reads (its settings()): Pause all, the Inbox switch and groups, the meetings switch and lead
 * time, the Autopilot switch, and nothing else. Built fresh from settings, so a change the announcer made to it never reaches them.
 */
function announcerView(s) {
  return {
    paused: s.paused === true,
    inbox: { on: s.inbox.on === true, groups: [...s.inbox.groups] },
    calendar: { on: s.calendar.on === true, lead: s.calendar.lead },
    autopilot: { on: s.autopilot.on === true },
  }
}

/** Saves a checked value (check() first). */
function save(appStorage, value) {
  return appStorage.set(KEY, value)
}

module.exports = { KEY, SPEED, LEAD, TRANSLATE_TO, defaults, check, normalize, load, save, announcerView }
