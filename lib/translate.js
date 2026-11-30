'use strict'
// Translation before speaking: Claude, on the person's own login, through claude -p with nothing of theirs loaded
// and no tools. Off by default; the person picks the model and the effort on the settings page.
//
// The argv, and why each flag (checked against claude --help of 2.1.332):
//  - --safe-mode: the person's plugins (and their hooks), skills, CLAUDE.md, agents and commands off.
//    --restricted alone still loaded the plugins, whose hooks would run on every reply.
//  - --restricted: the settings files (their hooks, permissions, env) ignored, no tool that runs code.
//  - --strict-mcp-config with no --mcp-config: no MCP server at all.
//  - --tools "": no tool at all; a translation reads nothing.
//  - --permission-prompts none: anything that would ask is denied at once (a prompt would wait until the
//    timeout, with nobody to answer it).
//  - --no-session-persistence: a reply's translation leaves no session in the person's history.
//  - --output-format text, --system-prompt: the translation alone on stdout, from a fixed prompt.
//  - --model, --effort: the person's picks, each from a closed list (an alias, never a string that could start
//    with "-"); "default" passes no --effort (Claude Code decides).
// The text goes on stdin, never in argv. cwd is the plugin's app folder, never the project. Every flag the run
// uses must be listed in claude --help first (as the editor's quick chat checks): an older Claude Code that
// ignored --safe-mode would run the person's hooks.
//
// A translation never rejects: it resolves { ok: true, text } or { ok: false, reason }, and the caller speaks the
// English text with the reason in its status.

/** The mockup's choices: a subset of the app's own lists (session-options.ts), hard-coded (a plugin cannot import them). */
const MODELS = ['haiku', 'sonnet', 'opus']
const EFFORTS = ['default', 'low', 'medium', 'high']
const DEFAULT_MODEL = 'haiku'
const DEFAULT_EFFORT = 'default'
const LANG = require('./languages')

// Every language of the table but English is a target; English too, for a text written in another language.
const LANGS = LANG.CODES

const REQUIRED_FLAGS = [
  '-p',
  '--model',
  '--safe-mode',
  '--restricted',
  '--strict-mcp-config',
  '--tools',
  '--permission-prompts',
  '--no-session-persistence',
  '--output-format',
  '--system-prompt',
]

/**
 * The fixed prompt. Measured on the way: Haiku kept names but left some in Latin letters, and the Russian voice
 * spells Latin letter by letter and reads digits badly, so names in Cyrillic and numbers as words are asked for.
 */
const article = (word) => (/^[AEIOU]/.test(word) ? 'an ' : 'a ')
function promptFor(l) {
  if (l.code === 'ru') {
    return [
      'You translate text into Russian for a Russian voice to read aloud.',
      'Output only the translation: no notes, no quotes, no markdown.',
      'Write every name, product and code word in Cyrillic letters, as a Russian speaker would say it',
      '(Heart: Харт, George: Джордж, GitHub: Гитхаб); keep a name a name, never translate its meaning.',
      'Write every number, version and unit as Russian words (3: три, v0.4: версия ноль точка четыре).',
      'Keep the meaning exact: never add, drop or summarise anything.',
      'If the text is already Russian, output it unchanged.',
    ].join(' ')
  }
  const p = l.prompt
  return [
    'You translate text into ' + p + ' for ' + article(p) + p + ' voice to read aloud.',
      'Output only the translation: no notes, no quotes, no markdown.',
    'Write every name, product and code word as ' + article(p) + p + ' speaker would say it' + (l.script ? ', in ' + l.script + ' letters' : '') + ';',
    'keep a name a name, never translate its meaning.',
    'Write every number, version and unit as ' + p + ' words.',
      'Keep the meaning exact: never add, drop or summarise anything.',
    'If the text is already ' + p + ', output it unchanged.',
  ].join(' ')
}
const PROMPTS = Object.freeze(Object.fromEntries(LANG.LANGUAGES.map((l) => [l.code, promptFor(l)])))

const TIMEOUT_MS = 30 * 1000
const HELP_TIMEOUT_MS = 15 * 1000
/** stdout and the help text are read up to this; the rest is dropped (a translation is never this long). */
const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_STDERR_CHARS = 300

// A translation runs at most this many times its source's length: past that it is cut at a sentence and ends with
// the "rest is on screen" sentence in that language (a model that rambles or repeats would otherwise read for long).
const MAX_GROWTH = 3
const REST = Object.freeze(Object.fromEntries(LANG.LANGUAGES.map((l) => [l.code, l.rest])))

const CLAUDE_HINT = 'Claude Code (claude) is not on your login-shell PATH'

function hasFlag(help, flag) {
  const esc = flag.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
  return new RegExp('(^|[\\s,\\[])' + esc + '(?=[\\s,=\\]<]|$)', 'm').test(help)
}

/** The flags that help (the output of claude --help) does not list. */
function missingFlags(help, flags = REQUIRED_FLAGS) {
  const text = typeof help === 'string' ? help : ''
  return flags.filter((f) => !hasFlag(text, f))
}

/** A pick from the page or the stored settings: anything off the lists is refused, never passed through. */
function checkPick({ to, model, effort }) {
  if (!LANGS.includes(to)) return { ok: false, reason: 'unknown language: ' + String(to).slice(0, 20) }
  if (!MODELS.includes(model)) return { ok: false, reason: 'model must be one of ' + MODELS.join(', ') }
  if (!EFFORTS.includes(effort)) return { ok: false, reason: 'effort must be one of ' + EFFORTS.join(', ') }
  return { ok: true }
}

function argvFor({ bin = 'claude', to, model, effort }) {
  const argv = [bin, '-p', '--model', model]
  if (effort !== DEFAULT_EFFORT) argv.push('--effort', effort)
  argv.push(
    '--safe-mode',
    '--restricted',
    '--strict-mcp-config',
    '--tools',
    '',
    '--permission-prompts',
    'none',
    '--no-session-persistence',
    '--output-format',
    'text',
    '--system-prompt',
    PROMPTS[to]
  )
  return argv
}

/**
 * Runs argv to its end: stdin written then closed, stdout and the end of stderr kept, killed (its process group)
 * at timeoutMs or when signal aborts. Never rejects: a spawn that throws resolves { spawnError }.
 */
function capture(spawn, argv, { cwd, stdin, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(argv, { cwd })
    } catch (e) {
      resolve({ spawnError: e })
      return
    }
    const out = []
    let outBytes = 0
    let err = ''
    let timedOut = false
    let aborted = false
    let done = false
    const finish = (exit) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve({
        code: exit ? exit.code : null,
        signal: exit ? exit.signal : null,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: err,
        timedOut,
        aborted,
      })
    }
    const kill = () => {
      try {
        child.kill()
      } catch {
        // gone already
      }
    }
    const onAbort = () => {
      aborted = true
      kill()
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    child.onData((b) => {
      if (outBytes >= MAX_OUTPUT_BYTES) return
      const buf = Buffer.from(b)
      out.push(buf.subarray(0, MAX_OUTPUT_BYTES - outBytes))
      outBytes += buf.length
    })
    child.onStderr((b) => {
      err = (err + Buffer.from(b).toString('utf8')).slice(-MAX_STDERR_CHARS * 4)
    })
    child.onExit(finish)
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      if (stdin !== undefined) child.write(Buffer.from(stdin, 'utf8'))
      child.end()
    } catch {
      // the child already exited: its onExit says how
    }
  })
}

const lastLine = (s) => {
  const lines = String(s).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  return (lines[lines.length - 1] || '').slice(0, MAX_STDERR_CHARS)
}
/**
 * The text cut to at most max characters at the last sentence end inside it (else the last space), then rest;
 * unchanged when it fits.
 */
function capLength(text, max, rest) {
  if (text.length <= max) return text
  const room = Math.max(0, max - rest.length - 1)
  const head = text.slice(0, room)
  let at = -1
  for (const m of head.matchAll(/[.!?…।](?=\s|$)/g)) at = m.index + 1
  if (at <= 0) at = head.lastIndexOf(' ')
  const kept = (at > 0 ? head.slice(0, at) : head).trim()
  return kept ? kept + ' ' + rest : rest
}

const seconds = (ms) => String(Math.round(ms / 100) / 10)

/**
 * createTranslator({ spawn, cwd }): spawn is ctx.processes.spawn (argv, { cwd }). translate(text, { to, model,
 * effort, signal }) -> { ok: true, text } | { ok: false, reason }.
 */
function createTranslator({ spawn, cwd, bin = 'claude', timeoutMs = TIMEOUT_MS, helpTimeoutMs = HELP_TIMEOUT_MS }) {
  async function check(effort, signal) {
    // Checked before each run: it takes well under a second (0.07 s measured), and an update of Claude Code
    // between two replies is then caught at once.
    const r = await capture(spawn, [bin, '--help'], { cwd, timeoutMs: helpTimeoutMs, signal })
    if (r.spawnError) return CLAUDE_HINT
    if (r.aborted) return 'cancelled'
    if (r.timedOut) return 'claude --help did not answer within ' + seconds(helpTimeoutMs) + ' s'
    const needed = effort !== DEFAULT_EFFORT ? [...REQUIRED_FLAGS, '--effort'] : REQUIRED_FLAGS
    const missing = missingFlags(r.stdout, needed)
    if (missing.length) {
      return 'the installed Claude Code lacks ' + missing.join(', ') + ', which a safe translation needs; update it (claude update)'
    }
    return null
  }

  async function translate(text, { to, model, effort, signal } = {}) {
    const pick = checkPick({ to, model, effort })
    if (!pick.ok) return { ok: false, reason: pick.reason }
    if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'nothing to translate' }
    const refused = await check(effort, signal)
    if (refused) return { ok: false, reason: refused }
    const r = await capture(spawn, argvFor({ bin, to, model, effort }), { cwd, stdin: text, timeoutMs, signal })
    if (r.spawnError) return { ok: false, reason: CLAUDE_HINT }
    if (r.aborted) return { ok: false, reason: 'cancelled' }
    if (r.timedOut) return { ok: false, reason: 'the translation took over ' + seconds(timeoutMs) + ' s' }
    if (r.code !== 0) {
      // stderr only: stdout is the translation (the person's text in another language), and the reason goes to the
      // status and the log.
      const why = lastLine(r.stderr)
      return { ok: false, reason: 'claude exited with ' + (r.code === null ? 'signal ' + r.signal : 'code ' + r.code) + (why ? ': ' + why : '') }
    }
    const out = r.stdout.replace(/\s+/g, ' ').trim()
    if (!out) return { ok: false, reason: 'claude answered nothing' }
    return { ok: true, text: capLength(out, MAX_GROWTH * text.length, REST[to]) }
  }

  return { translate }
}

module.exports = {
  createTranslator,
  capLength,
  MAX_GROWTH,
  REST,
  argvFor,
  checkPick,
  missingFlags,
  MODELS,
  EFFORTS,
  DEFAULT_MODEL,
  DEFAULT_EFFORT,
  LANGS,
  REQUIRED_FLAGS,
  PROMPTS,
  TIMEOUT_MS,
}
