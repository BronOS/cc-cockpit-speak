// The Recent panel's text and numbers, kept apart from the DOM so node --test can check them. Plain script: in the
// page it sets globalThis.SpeakRecent, under node it is a CommonJS module.
;(function (root) {
  'use strict'

  const KIND_NAMES = { reply: 'Reply', inbox: 'Inbox', calendar: 'Meeting', autopilot: 'Autopilot' }

  /** "10:41" (24-hour, local), or '' with no time. */
  function timeText(at, tz) {
    if (!Number.isFinite(at) || at <= 0) return ''
    const d = new Date(at)
    const h = tz === 'UTC' ? d.getUTCHours() : d.getHours()
    const m = tz === 'UTC' ? d.getUTCMinutes() : d.getMinutes()
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0')
  }

  /** The first words of a text on one line, at most n characters. */
  function snippet(text, n = 60) {
    const t = String(text || '').replace(/\s+/g, ' ').trim()
    return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t
  }

  /** A Recent row: its title, a language badge for one said in another language than English, and the muted line. */
  function rowView(it, tz) {
    const meta = [it.kind === 'reply' ? snippet(it.text) : KIND_NAMES[it.kind] || '', timeText(it.at, tz)]
    if (it.result === 'stopped' || it.result === 'failed') meta.push(it.result)
    return { title: it.label || KIND_NAMES[it.kind] || '', badge: typeof it.lang === 'string' && it.lang !== 'en' ? it.lang : null, meta: meta.filter(Boolean).join(' · ') }
  }

  /** "about 40 s left": seconds in fives above 10 s, minutes from a minute on; null when not known. */
  function leftText(ms) {
    if (!Number.isFinite(ms)) return null
    const s = Math.max(0, ms) / 1000
    if (s < 1.5) return 'almost done'
    if (s < 10) return 'about ' + Math.round(s) + ' s left'
    if (s < 60) return 'about ' + Math.min(55, Math.ceil(s / 5) * 5) + ' s left'
    return 'about ' + Math.round(s / 60) + ' min left'
  }

  /** The now-playing card: elapsedMs is the time since the playing event came, so "left" counts down between events. */
  function cardView(now, elapsedMs = 0) {
    const pieces = Number.isInteger(now.pieces) && now.pieces > 0 ? now.pieces : null
    const piece = pieces && Number.isInteger(now.piece) ? Math.min(now.piece, pieces) : null
    return {
      title: now.label || 'Playing',
      text: now.text || '',
      kind: now.kind || 'reply',
      piece: piece ? 'piece ' + piece + ' of ' + pieces : '',
      percent: piece ? Math.round((100 * piece) / pieces) : null,
      left: Number.isFinite(now.leftMs) ? leftText(now.leftMs - elapsedMs) : null,
    }
  }

  /** What the panel says instead of a list: server mode, not installed, installing, or an error. */
  function notice(m) {
    if (!m) return null
    if (m.serverMode) return { text: 'Speak works in the desktop app only.', settings: false }
    if (m.ready) return null
    const i = m.installing
    if (i) {
      const pct = Number.isFinite(i.done) && Number.isFinite(i.total) && i.total > 0 ? ', ' + Math.round((100 * i.done) / i.total) + '%' : ''
      const what = i.lang === 'ru' ? 'the Russian voices' : 'the voices'
      return { text: 'Installing ' + what + ': ' + (i.step || 'starting') + pct + '.', settings: true }
    }
    const t = (m.unavailable || 'Speak is not ready').replace(/\s*\(Settings › Plugins › Speak\)$/, '')
    return { text: /[.!?…]$/.test(t) ? t : t + '.', settings: true }
  }

  /** The rows under the card: the list without the item the card shows. */
  function listed(m) {
    const recent = m && Array.isArray(m.recent) ? m.recent : []
    return m && m.now ? recent.filter((x) => x.id !== m.now.id) : recent
  }

  /** The Go to tab button of an item: none for an announcement (or an app that cannot), disabled once the tab is gone. */
  function gotoView(it) {
    if (!it || (it.tab !== 'open' && it.tab !== 'closed')) return null
    return it.tab === 'open' ? { disabled: false, title: 'Go to tab' } : { disabled: true, title: 'This tab is closed' }
  }

  const api = { KIND_NAMES, listed, gotoView, timeText, snippet, rowView, leftText, cardView, notice }
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.SpeakRecent = api
})(typeof globalThis !== 'undefined' ? globalThis : this)
