'use strict'
// The Recent panel's host side, pure: the label each say carries, and what the host accepts from the runtime's
// list and its playing events before any of it reaches the panel. The texts themselves live in the voice worker's
// memory only (the runtime keeps the list); this host holds the latest copy in memory to draw the panel and to
// check the panel's Repeat and Stop ids, and never writes it anywhere: not appStorage, not a file, not the log.

const MAX_ITEMS = 20
const MAX_LABEL = 120
// A reply is cut to 6,000 characters before it is said in English; its Russian translation runs longer (numbers
// in words), so the full text a row opens gets room for that.
const MAX_TEXT = 12000
const MAX_ID = 100
const KINDS = ['reply', 'inbox', 'calendar', 'autopilot']
const LANGS = require('./languages').CODES
const RESULTS = ['played', 'replaced', 'stopped', 'dropped', 'duplicate', 'failed']

// The bidi and invisible format characters: a tab title or a mail subject is someone else's text, and a
// right-to-left override in a label would reorder the row around it.
const FORMAT = /[\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2069}\u{FEFF}]/gu

/**
 * The first n UTF-16 units, never ending in half a surrogate pair (an emoji cut in half is a lone surrogate, which
 * the voice worker cannot write back out as UTF-8).
 */
function whole(s, n) {
  const code = s.charCodeAt(n - 1)
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n)
}

/** Plain one-line text, control and format characters dropped, at most n characters (an ellipsis when cut). */
function plain(s, n) {
  const t = String(s).replace(FORMAT, '').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim()
  return t.length > n ? whole(t, n - 1) + '…' : t
}

/** Text that keeps its paragraphs (the full text a row opens), control and format characters dropped, capped. */
function body(s, n) {
  const t = String(s)
    .replace(/\r\n?/g, '\n')
    .replace(FORMAT, '')
    .replace(/[^\P{Cc}\n]/gu, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return t.length > n ? whole(t, n - 1) + '…' : t
}

const base = (p) => {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

/**
 * What a row shows for a say. A reply names its project and tab ("Reply · cc-cockpit / speak-team": the tab's own
 * name, else Claude's title for it); an announcement is its sentence ("Standup in 2 minutes."), in English even
 * when it is said in Russian.
 */
function labelFor({ kind, project, tab, text }) {
  if (kind === 'reply') {
    const p = plain(project || '', 60)
    const t = plain(tab || '', 60)
    const where = p && t ? p + ' / ' + t : p || t
    return plain(where ? 'Reply · ' + where : 'Reply', MAX_LABEL)
  }
  return plain(text || '', MAX_LABEL) || ({ calendar: 'Meeting', autopilot: 'Autopilot' }[kind] || 'Inbox')
}

/** The project's name for a label: its folder's name. */
const projectName = (projectDir) => base(projectDir)

/** The tab's name for a label: the person's name for it, else Claude's title. */
function tabName(info) {
  if (!info || typeof info !== 'object') return ''
  if (typeof info.name === 'string' && info.name.trim()) return info.name
  if (typeof info.title === 'string' && info.title.trim()) return info.title
  return ''
}

const str = (v, n) => (typeof v === 'string' && v.length > 0 && v.length <= n ? v : null)

/** One item of the runtime's list, checked and capped; null when it is not one. */
function item(v) {
  if (!v || typeof v !== 'object') return null
  const id = str(v.id, MAX_ID)
  if (!id || !KINDS.includes(v.kind) || typeof v.text !== 'string') return null
  const out = {
    id,
    kind: v.kind,
    label: plain(typeof v.label === 'string' ? v.label : '', MAX_LABEL) || labelFor({ kind: v.kind, text: v.text }),
    text: body(v.text, MAX_TEXT),
    lang: LANGS.includes(v.lang) ? v.lang : 'en',
    at: Number.isFinite(v.at) ? v.at : 0,
  }
  if (typeof v.tabId === 'string' && v.tabId.length <= MAX_ID) out.tabId = v.tabId
  if (RESULTS.includes(v.result)) out.result = v.result
  return out
}

/** The runtime's list (newest first), checked: at most 20, no repeated id. */
function items(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const v of list) {
    const it = item(v)
    if (!it || seen.has(it.id)) continue
    seen.add(it.id)
    out.push(it)
    if (out.length >= MAX_ITEMS) break
  }
  return out
}

const count = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : null)

/** A playing event, checked: { id, tabId?, playing, piece?, pieces?, leftMs? } or null. */
function playing(e) {
  if (!e || typeof e !== 'object') return null
  const id = str(e.id, MAX_ID)
  if (!id || typeof e.playing !== 'boolean') return null
  const out = { id, playing: e.playing }
  if (typeof e.tabId === 'string' && e.tabId.length <= MAX_ID) out.tabId = e.tabId
  const pieces = count(e.pieces, 10000)
  const piece = count(e.piece, 10000)
  if (pieces && piece && piece <= pieces) {
    out.piece = piece
    out.pieces = pieces
  }
  if (Number.isFinite(e.leftMs) && e.leftMs >= 0) out.leftMs = Math.min(e.leftMs, 24 * 3600 * 1000)
  return out
}

/** A Repeat or Stop from the panel: its id when the runtime listed it (or it is playing), else null. */
function knownId(m, list, now) {
  if (!m || typeof m !== 'object' || typeof m.id !== 'string') return null
  if (now && now.id === m.id) return m.id
  return list.some((x) => x.id === m.id) ? m.id : null
}

module.exports = { labelFor, projectName, tabName, items, item, playing, knownId, plain, body, MAX_ITEMS, MAX_LABEL }
