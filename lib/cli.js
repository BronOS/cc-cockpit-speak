'use strict'
// ccc speak: status (what the voices, the worker and the player are doing, the settings in short, the last
// error) and stop (whatever plays or waits, in every window). Pure: the host passes in what it knows.

const LANG = require('./languages')

const HELP = [
  'usage: ccc speak [status [--json]] | stop | help',
  '  status   the voices, the worker, the player, what is switched on, and the last error (--json: as JSON)',
  '  stop     stop what is playing or waiting to be said (every window)',
  '',
].join('\n')

function parse(argv) {
  const a = Array.isArray(argv) ? argv : []
  if (a.length === 0) return { cmd: 'status' }
  if ((a.length === 1 && a[0] === '--json') || (a.length === 2 && a[0] === 'status' && a[1] === '--json')) return { cmd: 'status', json: true }
  if (a.length > 1) return { error: 'too many arguments\n' + HELP }
  if (['status', 'stop'].includes(a[0])) return { cmd: a[0] }
  if (['help', '--help', '-h'].includes(a[0])) return { cmd: 'help' }
  return { error: 'unknown command: ' + String(a[0]).slice(0, 40) + '\n' + HELP }
}

const one = (s, n = 300) => String(s).replace(/\s+/g, ' ').trim().slice(0, n)

function voicesLine(st) {
  if (st.supported === false) return 'not supported on this computer'
  if (st.phase === 'installing' && st.installing) {
    const i = st.installing
    const lang = LANG.nameOf(i.lang === 'ru' ? 'ru' : 'en')
    const part = Number.isFinite(i.done) && Number.isFinite(i.total) && i.total > 0 ? ' (' + i.done + ' of ' + i.total + ')' : ''
    return 'installing ' + lang + ': ' + one(i.step || '', 120) + part
  }
  if (st.phase === 'installing') return 'installing'
  if (st.phase === 'missing') return 'not installed (Settings › Plugins › Speak › Install)'
  if (st.phase === 'error') return 'error: ' + one(st.error || 'unknown')
  const v = st.voices || {}
  return 'ready (' + ['English', v.ru ? 'Russian' : null].filter(Boolean).join(', ') + ')'
}

/** The status text. st: runtime.state(); s: the settings; last: { error?, result? }; onTabs: this window's count. */
function statusText({ st, s, last = {}, onTabs = 0, serverMode = false, testMode = false }) {
  if (serverMode) return 'Speak works in the desktop app only: this cockpit runs in server mode, so nothing is said here.\n'
  const lines = []
  if (testMode) lines.push('TEST MODE:   test-mode.json is on: each piece is recorded under test-recordings/, not played')
  lines.push('Voices:      ' + voicesLine(st || {}))
  lines.push('Worker:      ' + ((st && st.worker) || 'down'))
  lines.push('Player:      ' + ((st && st.player) || 'none found'))
  if (s) {
    lines.push('Paused:      ' + (s.paused ? 'yes (every event is silent)' : 'no'))
    lines.push('Replies:     ' + onTabs + ' tab' + (onTabs === 1 ? '' : 's') + ' on in this window')
    lines.push('Inbox:       ' + (s.inbox.on ? 'on, groups ' + (s.inbox.groups.join(', ') || 'none') : 'off'))
    lines.push('Meetings:    ' + (s.calendar.on ? 'on, ' + s.calendar.lead + ' minutes before' : 'off'))
    const t = s.translate
    lines.push('Translation: ' + (t.to === 'off' ? 'off' : 'into ' + LANG.nameOf(t.to) + ' with ' + t.model + (t.effort === 'default' ? '' : ', effort ' + t.effort)))
  }
  if (last.result) lines.push('Last said:   ' + one(last.result, 200))
  lines.push('Last error:  ' + (last.error ? one(last.error) : 'none'))
  return lines.join('\n') + '\n'
}

/**
 * ccc speak status --json: the fields a test or a script reads. workerPid and queueLength are the runtime's when it
 * reports them (null otherwise).
 */
function statusJson({ st, s, last = {}, onTabs = 0, serverMode = false, testMode = false }) {
  const r = st || {}
  const num = (v) => (Number.isFinite(v) ? v : null)
  return (
    JSON.stringify({
      serverMode,
      testMode,
      phase: serverMode ? null : r.phase || null,
      supported: r.supported !== false,
      voices: { en: !!(r.voices && r.voices.en), ru: !!(r.voices && r.voices.ru) },
      installing: r.installing || null,
      player: r.player || null,
      worker: r.worker || null,
      workerPid: num(r.workerPid),
      queueLength: num(r.queueLength),
      runtimeError: r.error || null,
      lastError: last.error || null,
      lastResult: last.result || null,
      tabsOn: onTabs,
      paused: s ? s.paused : null,
      translate: s ? s.translate : null,
    }) + '\n'
  )
}

module.exports = { parse, statusText, statusJson, HELP }
