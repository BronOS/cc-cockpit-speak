'use strict'
// The Speak settings page's decisions, free of the DOM so node:test can check them (test/settings-page.test.js
// requires this file; the page loads it as a classic script before index.js, where these become globals).
// index.js only turns them into elements, every string through textContent. The host checks every save
// (lib/settings.js) and refuses one that does not fit, so nothing here is a promise of validity.

/** The install box: what the head's chip says and which card the page draws, from the runtime's state. */
function installView(rt) {
  if (!rt) return { mode: 'absent', chip: { label: 'Missing', off: true } }
  if (rt.supported === false) return { mode: 'unsupported', chip: { label: 'Not supported', off: true } }
  if (rt.phase === 'installing') {
    const i = rt.installing || {}
    const total = Number(i.total)
    const done = Number(i.done)
    const percent = total > 0 && done >= 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : null
    return {
      mode: 'installing',
      chip: { label: 'Installing', spinner: true },
      lang: i.lang === 'ru' ? 'ru' : 'en',
      stepName: String(i.step || 'Starting'),
      step: String(i.step || 'Starting') + (percent !== null ? ': ' + amountText(done, total) : ''),
      percent,
    }
  }
  if (rt.phase === 'error') {
    // Two errors look alike in the runtime's state: the voices are installed but stopped (no player, the worker
    // failing), or the install itself failed before the English voices were there, which may be at its first step.
    const installed = !!(rt.voices && rt.voices.en)
    return { mode: 'error', chip: { label: 'Error', off: true }, error: String(rt.error || 'unknown error'), title: installed ? 'The voices stopped' : 'The install did not finish' }
  }
  if (rt.phase === 'ready' && rt.voices && rt.voices.en) {
    return { mode: 'ready', chip: { label: rt.worker === 'up' || !rt.worker ? 'Ready' : 'Starting', off: false }, ru: !!rt.voices.ru, player: rt.player || null }
  }
  return { mode: 'missing', chip: { label: 'Not installed', off: true } }
}

/**
 * The install's steps as the page saw them: the runtime names only the current one, so earlier steps the page saw
 * are shown done, then the current one. A new install (another language, or the list restarting) starts over.
 */
function stepsSeen(seen, view) {
  if (!view || view.mode !== 'installing') return { lang: null, steps: [] }
  const name = view.stepName
  const prev = seen && seen.lang === view.lang ? seen.steps : []
  if (!name) return { lang: view.lang, steps: prev }
  if (prev.length && prev[prev.length - 1] === name) return { lang: view.lang, steps: prev }
  if (prev.includes(name)) return { lang: view.lang, steps: [name] }
  return { lang: view.lang, steps: [...prev, name].slice(-8) }
}

/**
 * True when the new state differs from the old one only in the install's progress, so the page patches the bar
 * and the step in place instead of drawing everything again (which would close an open drop-down mid-install).
 */
function progressOnly(prev, next) {
  if (!prev || !next || !prev.runtime || !next.runtime) return false
  if (prev.runtime.phase !== 'installing' || next.runtime.phase !== 'installing') return false
  const strip = (m) => JSON.stringify({ ...m, runtime: { ...m.runtime, installing: m.runtime.installing && { lang: m.runtime.installing.lang, step: m.runtime.installing.step } } })
  return strip(prev) === strip(next)
}

/** "182 of 337 MB" for byte counts, else "3 of 7". */
function amountText(done, total) {
  if (total >= 1e6) return Math.round(done / 1e6) + ' of ' + Math.round(total / 1e6) + ' MB'
  return done + ' of ' + total
}

function tabsOnText(n) {
  if (!n) return 'No tabs on in this window'
  return n + (n === 1 ? ' tab' : ' tabs') + ' on in this window'
}

/** The settings with one field changed (path like ['inbox', 'on']); the original is left alone. */
function withChange(settings, pathParts, value) {
  const out = JSON.parse(JSON.stringify(settings))
  let o = out
  for (const k of pathParts.slice(0, -1)) o = o[k]
  o[pathParts[pathParts.length - 1]] = value
  return out
}

/** Inbox groups to offer: the window's groups in force, then picked ids Inbox does not show now (kept, named by id). */
function groupChoices(groups, picked) {
  const list = Array.isArray(groups) ? groups.map((g) => ({ id: g.id, name: g.name })) : []
  for (const id of picked || []) if (!list.some((g) => g.id === id)) list.push({ id, name: id, missing: true })
  if (!list.length) list.push({ id: 'now', name: 'Now' })
  return list
}

/** The groups after a checkbox: in Inbox's order, no repeats. */
function toggleGroup(picked, id, on) {
  const set = new Set(picked || [])
  if (on) set.add(id)
  else set.delete(id)
  return [...set]
}

/**
 * A language's row under Languages (lang: { code, name, ownInstall } from the host's list; rt: the runtime's state):
 * mode 'voice' (pick a voice and Play; enabled once the voices are ready), 'install' (a language with its own install,
 * Russian, not installed while the English voices are ready: the row offers Install), or 'later' (nothing to do on
 * the row yet: the English voices first, or an install running). help: the row's text. Russian's install is offered
 * on its own: no setting asks for it any more, and until it is there Russian text is read by the English voice.
 */
function languageRow(lang, rt) {
  const ready = installView(rt).mode === 'ready'
  if (!lang || !lang.ownInstall) {
    return { mode: 'voice', enabled: ready, help: 'Kokoro. Comes with the English voices, nothing more to install. Less natural than the English ones: listen first.' }
  }
  if (rt && rt.voices && rt.voices[lang.code]) return { mode: 'voice', enabled: ready, help: 'Silero. Free for personal, non-commercial use.' }
  const help = 'Silero, 1.0 GB more to install, free for personal, non-commercial use. Until it is installed, ' + lang.name + ' text is read by the English voice, which says "the ' + lang.name + ' words" for it.'
  if (ready) return { mode: 'install', enabled: false, help }
  if (rt && rt.phase === 'installing') return { mode: 'later', enabled: false, help: help + ' An install is running.' }
  if (!(rt && rt.voices && rt.voices.en)) return { mode: 'later', enabled: false, help: help + ' Install the English voices first.' }
  return { mode: 'later', enabled: false, help }
}

// English voices differ by accent, so it is named there; for the other languages every voice has the same one.
const ACCENTS = { US: 'American', British: 'British' }

/**
 * A voice option's text from the pins' entry: "Heart (female, American)", "Dora (female)". Sex and the English
 * accent only when the pins give them; never anything but those words.
 */
function voiceLabel(v, lang) {
  if (!v || typeof v !== 'object') return ''
  const name = String(v.label || v.id || '')
  const sex = v.sex === 'female' || v.sex === 'male' ? v.sex : null
  const accent = lang === 'en' && Object.prototype.hasOwnProperty.call(ACCENTS, v.accent) ? ACCENTS[v.accent] : null
  const more = [sex, accent].filter(Boolean)
  return more.length ? name + ' (' + more.join(', ') + ')' : name
}

/** The lead time typed in the box: a whole number of minutes, or null (the box is put back). */
function leadOf(text, { min, max }) {
  const t = String(text).trim()
  if (!/^\d{1,2}$/.test(t)) return null
  const n = Number(t)
  return n >= min && n <= max ? n : null
}

const api = { installView, stepsSeen, progressOnly, amountText, tabsOnText, withChange, groupChoices, toggleGroup, leadOf, voiceLabel, languageRow }
if (typeof module === 'object' && module.exports) module.exports = api
else globalThis.SpeakLogic = api
