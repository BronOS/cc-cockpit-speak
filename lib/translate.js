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
//  - --output-format text, --system-prompt: the translation alone on stdout, from a fixed prompt (an announcement:
//    one sentence, said once it is all there).
//  - --output-format stream-json --verbose --include-partial-messages instead, for a reply: one JSON object per line,
//    the text arriving as text_delta events while Claude writes (stream-json needs --verbose with -p, and the deltas
//    need --include-partial-messages), so the voice can start on the first sentence instead of waiting for the
//    whole translation (Haiku thinks 3.5-7 s before its first word, then writes for 2 s or more).
//  - --model, --effort: the person's picks, each from a closed list (an alias, never a string that could start
//    with "-"); "default" passes no --effort (Claude Code decides).
// The text goes on stdin, never in argv, fenced as <text>\n...\n</text>: the prompt says the text is what lies
// between the tags, which kept Haiku from dropping an opening paragraph it took for a preamble (2 of 20 real replies
// lost theirs without it). cwd is the plugin's app folder, never the project. Every flag the run uses must be
// listed in claude --help first (as the editor's quick chat checks): an older Claude Code that ignored --safe-mode
// would run the person's hooks.
//
// A translation never rejects: translate() resolves { ok: true, text } or { ok: false, reason }, and the caller
// speaks the English text with the reason in its status. translateStream() hands over complete sentences as they
// arrive and resolves the same way once the run is over, with said: whether any sentence was handed over (after
// that, a failure can only stop the reading there).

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
/** What a streamed run adds to REQUIRED_FLAGS (stream-json is a value of --output-format, already required). */
const STREAM_FLAGS = ['--verbose', '--include-partial-messages']

/**
 * The fixed prompts. Russian is the one tested blind on 20 real replies (2026-11-30): against the prompt before it,
 * major errors went from 7 to 2 and the two dropped opening paragraphs came back. Its rules come from what the voice
 * can read: the Russian voice spells Latin letters one by one and reads digits badly, so names go in Cyrillic and
 * numbers in words, each kind of number said its own way; "translate ordinary words" is there because a rule of
 * "no Latin letter" alone made a model transliterate everyday English ("канселд") instead of translating it. Its
 * example uses no word or number of the test texts.
 */
const PROMPT_RU = `You translate a text into Russian for a Russian voice to read aloud. The text comes between <text> and </text>.

Translate all of it, from its first sentence to its last: never skip, shorten, merge or summarise a sentence or a paragraph, even one that looks like an introduction or a status line. Output only the translation: no notes, no quotes around it, no markdown, no tags.

The voice cannot read Latin letters or digits, so:
- Translate every ordinary English word, phrase, quote and interface label into natural Russian (user: пользователь; the fix: исправление; "left the window open": «оставил окно открытым»). Never spell an ordinary English word in Cyrillic letters.
- Names are never translated, but they are still written in Cyrillic letters, as a Russian speaker would say them: people, products, companies, projects, files, commands and code identifiers (GitHub: Гитхаб; Spotify: Спотифай; claude-config: клод-конфиг; npm test: эн-пи-эм тест). Say an abbreviation letter by letter (API: эй-пи-ай; SSH: эс-эс-эйч; VM: ви-эм).
- Write every number in Russian words: a quantity as a whole number (8089: восемь тысяч восемьдесят девять), a decimal with целых (2.7: две целых семь десятых), a version part by part with точка (0.30.0: ноль точка тридцать точка ноль), a label made of a letter and a number as it is said (D7: ди-семь; md5: эм-ди-пять).

The answer must contain no Latin letter and no digit at all.

Keep the meaning exact, and keep every negation: no, not, never, without and words ending in -less or starting with un- (tokenless login: вход без токена; unsent: неотправленный).

Example:
<text>The bot account is ready: tokenless login, your GPG key. Cockpit 0.2.4 answers on port 8089 in 2.7 s; run npm test, then mark D7 as fixed.</text>
Учётная запись бота готова: вход без токена, ваш джи-пи-джи ключ. Кокпит версии ноль точка два точка четыре отвечает на порту восемь тысяч восемьдесят девять за две целых семь десятых секунды; запустите эн-пи-эм тест, а затем отметьте ди-семь как исправленное.`

/**
 * The other languages keep their own short prompt (a Latin-script voice can read a name as written; Hindi has its
 * script), plus what the Russian one taught that is not about Russian: the fence, translating all of it from the
 * first sentence, no tags, ordinary words translated rather than respelled, every negation kept.
 */
const article = (word) => (/^[AEIOU]/.test(word) ? 'an ' : 'a ')
function promptFor(l) {
  if (l.code === 'ru') return PROMPT_RU
  const p = l.prompt
  return [
    'You translate a text into ' + p + ' for ' + article(p) + p + ' voice to read aloud. The text comes between <text> and </text>.',
    'Translate all of it, from its first sentence to its last: never skip, shorten, merge or summarise a sentence or a paragraph, even one that looks like an introduction or a status line.',
    'Output only the translation: no notes, no quotes around it, no markdown, no tags.',
    'Translate every ordinary word, phrase, quote and interface label into natural ' + p + '; never spell an ordinary English word in another script.',
    'Write every name, product and code word as ' + article(p) + p + ' speaker would say it' + (l.script ? ', in ' + l.script + ' letters' : '') + ';',
    'keep a name a name, never translate its meaning.',
    'Write every number, version and unit as ' + p + ' words.',
    'Keep the meaning exact, and keep every negation: no, not, never, without and words ending in -less or starting with un-.',
    'If the text is already ' + p + ', output it unchanged.',
  ].join(' ')
}
const PROMPTS = Object.freeze(Object.fromEntries(LANG.LANGUAGES.map((l) => [l.code, promptFor(l)])))

/**
 * The text as it goes on stdin: between <text> and </text>, each on its own line. A </text> inside the text (a reply
 * about this very prompt, an HTML snippet) would close the fence early and the rest would read as an instruction, so
 * it is written </ text>, which no longer closes it.
 */
const fence = (text) => '<text>\n' + String(text).replace(/<\/\s*text\s*>/gi, '</ text>') + '\n</text>'
/** A model that echoes the fence anyway: its tags are dropped from what is said. */
const unfence = (text) => String(text).replace(/<\/?\s*text\s*>/gi, ' ')

const TIMEOUT_MS = 30 * 1000
const HELP_TIMEOUT_MS = 15 * 1000
// A streamed run: TIMEOUT_MS is its bound to the first sentence (past it the English original is said, as for a
// translation that took too long); after that, no new text for STALL_MS stops the reading where it is; STREAM_MAX_MS
// is a last bound on the whole run (the 3x cap and the stall bound it already, unless a model trickles a word at a
// time for minutes).
const STALL_MS = 15 * 1000
const STREAM_MAX_MS = 5 * 60 * 1000
/** Bytes of one stream-json line kept while it is incomplete: a line past it is not Claude's answer. */
const MAX_LINE_BYTES = 4 * 1024 * 1024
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

/** The run's argv; stream: a reply's run, its text as stream-json events (see the header). */
function argvFor({ bin = 'claude', to, model, effort, stream = false }) {
  const argv = [bin, '-p', '--model', model]
  if (effort !== DEFAULT_EFFORT) argv.push('--effort', effort)
  argv.push('--safe-mode', '--restricted', '--strict-mcp-config', '--tools', '', '--permission-prompts', 'none', '--no-session-persistence')
  if (stream) argv.push('--output-format', 'stream-json', ...STREAM_FLAGS)
  else argv.push('--output-format', 'text')
  argv.push('--system-prompt', PROMPTS[to])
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
 * The text cut to at most max characters at the last sentence end inside it (else the last space, unless words is
 * false), then rest; unchanged when it fits.
 */
function capLength(text, max, rest, { words = true } = {}) {
  if (text.length <= max) return text
  const room = Math.max(0, max - rest.length - 1)
  const head = text.slice(0, room)
  let at = -1
  for (const m of head.matchAll(/[.!?…।](?=\s|$)/g)) at = m.index + 1
  if (at <= 0 && !words) return rest
  if (at <= 0) at = head.lastIndexOf(' ')
  const kept = (at > 0 ? head.slice(0, at) : head).trim()
  return kept ? kept + ' ' + rest : rest
}

const seconds = (ms) => String(Math.round(ms / 100) / 10)

// The worker splits a text into sentences at one of .!?। followed by whitespace, and at a line end
// (worker/speak_worker.py chunks and pieces). A streamed sentence is handed over only at such an end, and only once
// the whitespace after the mark has arrived: "0.30" or "успешно." at the end of a delta is not an end yet.
const SENTENCE_END = /[.!?।](?=\s)|\n/g
const oneLine = (t) => unfence(t).replace(/\s+/g, ' ').trim()

/**
 * Complete sentences out of streamed text, in order, under the 3x cap. createSentences({ max, rest, emit }):
 * push(text) adds what arrived and emits every complete sentence now known (several at once when a delta held them,
 * joined on one line, as translate() makes its text); end() emits the rest on a clean end. Once the cap applies,
 * what is left is cut at a sentence by capLength, the rest-on-screen sentence emitted after it, and capped turns
 * true: nothing more is emitted. The emitted texts, joined by single spaces, are never longer than max (bar the
 * rest sentence alone when max is shorter than it, as capLength).
 *
 * A sentence that would end inside the last rest.length + 1 characters of max is held, not emitted: whether the
 * cap applies is known only once the stream ends or runs past max. A short reply (a few words) is therefore said
 * whole at the end; the cap is 3x, so a normal reply streams until close to its end.
 */
function createSentences({ max, rest, emit }) {
  const room = max - rest.length - 1
  let handed = 0 // characters emitted, counting one space between two emits
  let buf = '' // what arrived and is not emitted: held sentences, then the partial last one
  let count = 0
  let capped = false
  let over = false
  const out = (t) => {
    if (!t) return
    handed += (handed ? 1 : 0) + t.length
    count++
    emit(t)
  }
  const used = (t) => handed + (handed && t ? 1 : 0) + t.length
  function cap() {
    // translate()'s cut on what is left. Once a sentence was said, only at a sentence end: a sentence cut off at a
    // word after whole ones would sound like a slip, and the rest-on-screen sentence says the same without it.
    out(capLength(oneLine(buf), Math.max(0, max - handed - (handed ? 1 : 0)), rest, { words: handed === 0 }))
    buf = ''
    capped = over = true
  }
  return {
    push(text) {
      if (over || !text) return
      buf += text
      let at = -1
      for (const m of buf.matchAll(SENTENCE_END)) at = m.index + 1
      if (at > 0) {
        const done = oneLine(buf.slice(0, at))
        if (used(done) <= room) {
          buf = buf.slice(at)
          out(done)
        }
      }
      if (used(oneLine(buf)) > max) cap()
    },
    end() {
      if (over) return
      over = true
      const t = oneLine(buf)
      buf = ''
      if (used(t) <= max) out(t)
      else {
        over = false
        buf = t
        cap()
      }
    },
    get count() {
      return count
    },
    get capped() {
      return capped
    },
  }
}

/**
 * One line of claude's stream-json output, as Claude Code 2.1.332 writes it (checked against the real one):
 *   {"type":"stream_event","event":{"type":"content_block_delta","index":N,"delta":{"type":"text_delta","text":"..."}}}
 * carries the answer as it is written; thinking comes as thinking_delta events (never said), at whatever index;
 * {"type":"stream_event","event":{"type":"message_start",...}} opens an answer; the last line is
 * {"type":"result","subtype":"success","is_error":false,"result":"<the whole text>",...}. Everything else (the init
 * line, statuses, the assistant message repeating the text, rate-limit events) is skipped.
 * Returns { text } | { start: true } | { result: { error, text } } | null.
 */
function streamLine(line) {
  let o
  try {
    o = JSON.parse(line)
  } catch {
    return null
  }
  if (!o || typeof o !== 'object') return null
  if (o.type === 'stream_event' && o.event && typeof o.event === 'object') {
    const e = o.event
    if (e.type === 'message_start') return { start: true }
    if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta' && typeof e.delta.text === 'string') return { text: e.delta.text }
    return null
  }
  if (o.type === 'result') {
    // The kind of error only, never the result text: on a failure it may quote the input.
    const error = o.is_error === true || (typeof o.subtype === 'string' && o.subtype !== 'success') ? String(o.subtype || 'error').slice(0, 60) : null
    return { result: { error, text: typeof o.result === 'string' ? o.result : null } }
  }
  return null
}

/**
 * createTranslator({ spawn, cwd }): spawn is ctx.processes.spawn (argv, { cwd }).
 *   translate(text, { to, model, effort, signal }) -> { ok: true, text } | { ok: false, reason }
 *   translateStream(text, { to, model, effort, signal, onText }) -> { ok: true, text, said, firstMs, capped }
 *     | { ok: false, reason, said, firstMs }: onText(sentences) for each complete sentence (or several) as they arrive.
 */
function createTranslator({
  spawn,
  cwd,
  bin = 'claude',
  timeoutMs = TIMEOUT_MS,
  helpTimeoutMs = HELP_TIMEOUT_MS,
  stallMs = STALL_MS,
  streamMaxMs = STREAM_MAX_MS,
}) {
  async function check(effort, signal, stream) {
    // Checked before each run: it takes well under a second (0.07 s measured), and an update of Claude Code
    // between two replies is then caught at once.
    const r = await capture(spawn, [bin, '--help'], { cwd, timeoutMs: helpTimeoutMs, signal })
    if (r.spawnError) return CLAUDE_HINT
    if (r.aborted) return 'cancelled'
    if (r.timedOut) return 'claude --help did not answer within ' + seconds(helpTimeoutMs) + ' s'
    const needed = [...REQUIRED_FLAGS, ...(stream ? STREAM_FLAGS : []), ...(effort !== DEFAULT_EFFORT ? ['--effort'] : [])]
    const missing = missingFlags(r.stdout, needed)
    if (missing.length) {
      return 'the installed Claude Code lacks ' + missing.join(', ') + ', which a safe translation needs; update it (claude update)'
    }
    return null
  }

  const exitReason = (code, sig, stderr) => {
    // stderr only: stdout is the translation (the person's text in another language), and the reason goes to the
    // status and the log.
    const why = lastLine(stderr)
    return 'claude exited with ' + (code === null ? 'signal ' + sig : 'code ' + code) + (why ? ': ' + why : '')
  }

  async function translate(text, { to, model, effort, signal } = {}) {
    const pick = checkPick({ to, model, effort })
    if (!pick.ok) return { ok: false, reason: pick.reason }
    if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'nothing to translate' }
    const refused = await check(effort, signal, false)
    if (refused) return { ok: false, reason: refused }
    const r = await capture(spawn, argvFor({ bin, to, model, effort }), { cwd, stdin: fence(text), timeoutMs, signal })
    if (r.spawnError) return { ok: false, reason: CLAUDE_HINT }
    if (r.aborted) return { ok: false, reason: 'cancelled' }
    if (r.timedOut) return { ok: false, reason: 'the translation took over ' + seconds(timeoutMs) + ' s' }
    if (r.code !== 0) return { ok: false, reason: exitReason(r.code, r.signal, r.stderr) }
    const out = oneLine(r.stdout)
    if (!out) return { ok: false, reason: 'claude answered nothing' }
    return { ok: true, text: capLength(out, MAX_GROWTH * text.length, REST[to]) }
  }

  async function translateStream(text, { to, model, effort, signal, onText } = {}) {
    const t0 = Date.now()
    const pick = checkPick({ to, model, effort })
    if (!pick.ok) return { ok: false, reason: pick.reason, said: false, firstMs: null }
    if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'nothing to translate', said: false, firstMs: null }
    const refused = await check(effort, signal, true)
    if (refused) return { ok: false, reason: refused, said: false, firstMs: null }
    if (signal && signal.aborted) return { ok: false, reason: 'cancelled', said: false, firstMs: null }
    let child
    try {
      child = spawn(argvFor({ bin, to, model, effort, stream: true }), { cwd })
    } catch {
      return { ok: false, reason: CLAUDE_HINT, said: false, firstMs: null }
    }
    return new Promise((resolve) => {
      const parts = []
      let firstMs = null
      let why = null // our own reason to end the run early (a timer, the cap, a restart), or 'cancelled'
      let textStarted = false
      let result = null
      let err = ''
      let pending = Buffer.alloc(0)
      let finished = false
      let stallTimer = null
      const sentences = createSentences({
        max: MAX_GROWTH * text.length,
        rest: REST[to],
        emit: (t) => {
          parts.push(t)
          if (firstMs === null) {
            firstMs = Date.now() - t0
            clearTimeout(firstTimer)
          }
          try {
            if (typeof onText === 'function') onText(t)
          } catch {
            // the caller's listener: never the run's end
          }
        },
      })
      const kill = () => {
        try {
          child.kill()
        } catch {
          // gone already
        }
      }
      const stop = (reason) => {
        if (why) return
        why = reason
        kill()
      }
      const armStall = () => {
        clearTimeout(stallTimer)
        stallTimer = setTimeout(() => stop('the translation stalled: no new text for ' + seconds(stallMs) + ' s'), stallMs)
      }
      const firstTimer = setTimeout(() => stop('no translated sentence within ' + seconds(timeoutMs) + ' s'), timeoutMs)
      const maxTimer = setTimeout(() => stop('the translation took over ' + seconds(streamMaxMs) + ' s'), streamMaxMs)
      const onAbort = () => stop('cancelled')

      function onLine(line) {
        if (why) return
        const ev = streamLine(line)
        if (!ev) return
        if (ev.start && textStarted) {
          // A second answer after text began (a retry inside claude) would say the opening twice.
          return stop('claude started its answer again')
        }
        if (typeof ev.text === 'string') {
          textStarted = true
          sentences.push(ev.text)
          if (sentences.capped) return stop('capped')
          // Any new text, a partial sentence too, resets the stall clock once speech began.
          if (firstMs !== null) armStall()
          return
        }
        if (ev.result) result = ev.result
      }

      child.onData((b) => {
        if (finished) return
        pending = pending.length ? Buffer.concat([pending, Buffer.from(b)]) : Buffer.from(b)
        let i
        // Lines are cut on the byte, then decoded whole: a Cyrillic letter split across two reads stays one letter.
        while ((i = pending.indexOf(0x0a)) >= 0) {
          const line = pending.subarray(0, i).toString('utf8')
          pending = pending.subarray(i + 1)
          if (line.trim()) onLine(line)
        }
        if (pending.length > MAX_LINE_BYTES) {
          pending = Buffer.alloc(0)
          stop("claude's output was not a stream of events")
        }
      })
      child.onStderr((b) => {
        err = (err + Buffer.from(b).toString('utf8')).slice(-MAX_STDERR_CHARS * 4)
      })
      child.onExit((exit) => {
        if (finished) return
        finished = true
        clearTimeout(firstTimer)
        clearTimeout(maxTimer)
        clearTimeout(stallTimer)
        if (signal) signal.removeEventListener('abort', onAbort)
        if (pending.length && !why) onLine(pending.toString('utf8'))
        const said = sentences.count > 0
        const fail = (reason) => resolve({ ok: false, reason, said, firstMs })
        if (why === 'capped') return resolve({ ok: true, text: parts.join(' '), said, firstMs, capped: true })
        if (why) return fail(why)
        if (exit && exit.code !== 0) return fail(exitReason(exit.code, exit.signal, err))
        if (result && result.error) return fail('claude reported an error (' + result.error + ')')
        // No delta came (an older claude that ignores --include-partial-messages): the result line has the text.
        if (!textStarted && result && result.text) sentences.push(result.text)
        // A clean end: the partial last sentence is said too (on a failure it is dropped with the rest).
        sentences.end()
        if (!sentences.count) return fail('claude answered nothing')
        resolve({ ok: true, text: parts.join(' '), said: true, firstMs, capped: sentences.capped })
      })
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        child.write(Buffer.from(fence(text), 'utf8'))
        child.end()
      } catch {
        // the child already exited: its onExit says how
      }
    })
  }

  return { translate, translateStream }
}

module.exports = {
  createTranslator,
  createSentences,
  streamLine,
  fence,
  STREAM_FLAGS,
  STALL_MS,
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
