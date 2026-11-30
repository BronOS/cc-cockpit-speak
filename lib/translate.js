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

/*
 * For a voice that reads only its own script (languages.js ownScript): the reminder, said again after the fence, last
 * thing before the answer: what the answer may not contain. Translated in pieces, Haiku left far more names in Latin
 * and numbers in digits than on a whole reply (211 Latin words and 46 digit groups over 20 replies, against 63 and
 * 12, 2026-11-30); the reminder alone took the six worst replies from 120 Latin words to 72. The Russian text is the
 * measured one; the others are the same words in their own terms. What it leaves goes to the fix step (lib/pieces.js).
 */
function reminderFor(l) {
  if (!l.ownScript) return ''
  const p = l.prompt
  return 'Translate the text above into ' + p + ', all of it. Your answer must contain no Latin letter and no digit at all: ' +
    'write every name (product, company, project, file, command, setting, code word) in ' + l.script + ' as ' + article(p) + p +
    ' speaker would say it, every abbreviation letter by letter in ' + l.script + ', every number in ' + p + ' words.'
}
const REMINDERS = Object.freeze(Object.fromEntries(LANG.LANGUAGES.map((l) => [l.code, reminderFor(l)])))
/** What the voice of `to` cannot read (a Latin letter or a digit), or null for a voice that reads them. */
const UNREADABLE = /[A-Za-z0-9]/
const unreadableIn = (to) => (LANG.of(to) && LANG.of(to).ownScript ? UNREADABLE : null)

/*
 * The fix step's call (lib/pieces.js): what the reminder still left in Latin letters or digits goes to a second, short
 * claude run with its own system prompt, which answers only "word<TAB>spoken form" lines; the code puts each accepted
 * form in place of exactly that word, so the call cannot change anything else (a free-form rewrite of the text once
 * wrote a chatty comment into it, 2026-11-30). Russian only: the measured prompt, its examples Russian ones. Hindi has
 * the reminder only until a prompt with Hindi examples is checked by someone who reads it.
 */
const MAP_PROMPTS = Object.freeze({
  ru: 'You help a Russian voice that cannot read Latin letters or digits. You get a Russian text and a list of words from it written in Latin letters or digits. For each word, give how a Russian speaker would say it there, written in Cyrillic letters only: a name or product as it sounds (GitHub: \u0413\u0438\u0442\u0445\u0430\u0431; Inbox: \u0418\u043d\u0431\u043e\u043a\u0441), an abbreviation letter by letter (FM: \u044d\u0444-\u044d\u043c; API: \u044d\u0439-\u043f\u0438-\u0430\u0439), a number in Russian words in the form that fits its place in the text, a code word or setting as it sounds. Never translate a name by its meaning.\n\nAnswer only with one line per word: the word exactly as given, a tab, its spoken form. No other text, no explanation, no numbering.',
})
// A word the voice cannot read: its core, without the punctuation stuck to it ("Mac," is Mac; "v0.30.0" stays whole).
// Never a part of a longer Latin word or number: café or x² is not cut into (a Russian ending, "Macе", may follow).
const WORD = /(?<![\p{Script=Latin}\p{N}])[A-Za-z0-9](?:[A-Za-z0-9._/+-]*[A-Za-z0-9])?(?![\p{Script=Latin}\p{N}])/gu
// The words named in one call (they come from the person's text, so they are capped), and the call's bound: a slow
// map costs its fix, never the reply (the reply's stall, lib/pieces.js STARVED_MS, leaves room for it).
const MAP_WORDS = 60
// What a spoken form may hold: Cyrillic letters, plain spaces (a tab or a line separator would end the line for the
// voice, or hide a second one), hyphens, apostrophes.
const SPOKEN = /^[\p{Script=Cyrillic} '’-]+$/u
const MAP_FORM_WORDS = 5
// A number word: a Russian numeral or ordinal in any of its forms (a number takes the case its place needs: "двадцать
// шестого", "ноля"), and the words a number with points is read with ("три целых и пять десятых"). A closed list of
// stems with their endings, matched whole: a word that only starts like one (двигатель, цель) is not a number word.
const ORD = '(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ым|им|ом|ем|ую|юю|ых|их|ыми|ими|ей|ья|ье|ьи|ьего|ьему|ьим|ьем|ью|ьих|ьими)'
const TEENS = '(?:один|две|три|четыр|пят|шест|сем|восем|девят)надцат'
const NUMBER_WORDS = [
  '(?:нол|нул)(?:ь|я|ю|ем|ём|е)',
  'од(?:ин|на|но|ни|ного|ной|ному|ним|ном|ну|них|ними|ною)',
  'дв(?:а|е|ух|ум|умя)', 'об(?:а|е|оих|еих|оим|еим)', 'тр(?:и|ёх|ех|ём|ем|емя)', 'четыр(?:е|ёх|ех|ём|ем|ьмя)',
  `(?:пят|шест|сем|восем|восьм|девят|десят|двадцат|тридцат|${TEENS})(?:ь|и|ью)`,
  'сорок(?:а)?', 'девяност[оа]', 'ст[оа]', 'полтор(?:а|ы|ах)',
  '(?:пят|шест|сем|восем|восьм)(?:ь|и|ью)десят(?:ь|и|ью)?',
  '(?:двест|трист|четырест)[иа]', '(?:двух|трех|трёх|четырех|четырёх|пяти|шести|семи|восьми|девяти)сот',
  '(?:пят|шест|сем|восем|девят)ьсот', '(?:двум|трем|трём|четырем|четырём|пяти|шести|семи|восьми|девяти)ст(?:ам|ами|ах)',
  'тысяч(?:а|и|у|ей|ею|ам|ами|ах)?', '(?:миллион|миллиард)(?:а|у|ом|е|ы|ов|ам|ами|ах)?',
  `(?:перв|втор|трет|четв[её]рт|пят|шест|седьм|восьм|девят|десят|${TEENS}|двадцат|тридцат|сороков|` +
    `(?:пяти|шести|семи|восьми)десят|девяност|сот|(?:двух|трех|трёх|четырех|четырёх|пяти|шести|семи|восьми|девяти)сот|` +
    `тысячн|миллионн|нулев)${ORD}`,
  'цел(?:ых|ая|ой|ую)', '(?:десят|сот|тысячн)(?:ых|ая|ой|ую)', 'точк(?:а|и|у|ой)', 'запят(?:ая|ой|ую)', 'и',
]
const NUMBER_WORD = new RegExp(`^(?:${NUMBER_WORDS.join('|')})$`)
/** The parts of a token: split at - _ . / and where a lowercase letter or a digit meets a capital or a digit run. */
const partsOf = (word) => word.split(/[-_./]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/).filter(Boolean)
/**
 * The bound of a reading of the word: at most one word more than the token has parts ("API": two; "macOS": three),
 * and no more than the reading itself can have (below); for a number (digits and points), a word per digit and two
 * per point plus one for its ending ("три целых пять десятых"); and its length, hyphens and apostrophes counted (so a
 * form cannot be padded with them): seven characters for a capital said by its name ("дабл-ю" and a joining hyphen),
 * four for another letter, twelve for a digit, eight for a separator ("точка"). Checked against real map answers
 * (2026-11-30); the test has the shapes it must take.
 */
function readingBound(word) {
  const number = /^[0-9][0-9.,]*$/.test(word)
  // A reading's own count: a capital said by its name a word each, a name or word part one, a digit a word at most, a
  // separator one (two in a number), a number one more for its ending. The tighter of the two holds: "Mac" one word,
  // "API" two (its letters joined by hyphens), "libfoo.so" three.
  const digits = /[0-9]/.test(word)
  let own = digits ? 1 : 0
  for (const c of word.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+|[^A-Za-z0-9]/g) || []) {
    own += /^[A-Z]+$/.test(c) || /^[0-9]+$/.test(c) ? c.length : /^[a-z]/i.test(c) ? 1 : digits ? 2 : 1
  }
  let words = number ? own : Math.min(own, partsOf(word).length + 1)
  let chars = 0
  for (const c of word) chars += /[A-Z]/.test(c) ? 7 : /[a-z]/.test(c) ? 4 : /[0-9]/.test(c) ? 12 : 8
  return { words: Math.min(Math.max(words, 1), MAP_FORM_WORDS), chars }
}
const MAP_MS = 15 * 1000
/** The distinct words of text the voice of `to` cannot read, in order, capped. */
// NFC first: a decomposed é (e and a combining accent) is one letter, so café is not cut into at its e.
const mapWords = (text) => [...new Set(String(text).normalize('NFC').match(WORD) || [])].slice(0, MAP_WORDS)
/**
 * The accepted lines of a map answer: a listed word, a tab, a spoken form of Cyrillic letters, plain spaces, hyphens
 * and apostrophes only, no more words and characters than a reading of that word can have (readingBound: a form is
 * never a phrase put in a word's place), and for a number (digits, points) number words only. Any other line is
 * ignored: a measured run let a spoken form with a note in brackets after it through a looser check.
 */
function parseMap(answer, words) {
  const listed = new Set(words)
  const map = new Map()
  for (const line of String(answer).split('\n')) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const word = line.slice(0, tab).trim()
    const spoken = line.slice(tab + 1).trim()
    if (!listed.has(word) || !SPOKEN.test(spoken) || !/\p{Script=Cyrillic}/u.test(spoken)) continue
    const bound = readingBound(word)
    const said = spoken.split(/ +/)
    if (said.length > bound.words || spoken.replace(/ /g, '').length > bound.chars) continue
    // An abbreviation said letter by letter joins the letters' names with hyphens, and no Latin letter's Russian name
    // is longer than five letters: a hyphen-joined phrase ("не-нажимай-сюда") in its place is not taken.
    if (/^[A-Z]+$/.test(word) && /-/.test(spoken) && spoken.split(/[ -]+/).some((seg) => seg.length > 5)) continue
    if (/^[0-9.,]+$/.test(word) && !said.every((w) => w.split('-').every((part) => NUMBER_WORD.test(part.toLowerCase())))) continue
    map.set(word, spoken)
  }
  return map
}
/** text with each mapped word in place (by its core: punctuation around it stays). */
const applyMap = (text, map) => String(text).normalize('NFC').replace(WORD, (w) => (map.has(w) ? map.get(w) : w))

/**
 * The text as it goes on stdin: between <text> and </text>, each on its own line. A </text> inside the text (a reply
 * about this very prompt, an HTML snippet) would close the fence early and the rest would read as an instruction, so
 * it is written </ text>, which no longer closes it.
 */
const fence = (text) => '<text>\n' + String(text).replace(/<\/\s*text\s*>/gi, '</ text>') + '\n</text>'
/** stdin of a translation: the fenced text, then the target's reminder when it has one. */
const stdinFor = (text, to, tail = REMINDERS[to]) => fence(text) + (tail ? '\n\n' + tail : '')
/** A model that echoes the fence anyway: its tags are dropped from what is said. */
const unfence = (text) => String(text).replace(/<\/?\s*text\s*>/gi, ' ')

const TIMEOUT_MS = 30 * 1000
const HELP_TIMEOUT_MS = 15 * 1000
// The clocks of one streamed run (a reply's piece; lib/pieces.js has the reply's own, the first speech among them):
//  - firstSentenceMs (TIMEOUT_MS when left out; a reply's pieces pass 0, the reply keeps that clock): from the call,
//    the --help check and the wait for a slot included, to the first sentence; past it the run fails.
//  - IDLE_MS: no new text at all (a partial sentence counts) for this long, from the spawn or its last text (never the
//    reply's start: a piece that waited for a slot or runs behind others is not cut for that), and
//    the run fails. Generous: Haiku thought for 17-29 s on 2,000 characters and more before its first word.
//  - STREAM_MAX_MS: a last bound on the whole run (the 3x cap and the idle clock bound it already, unless a model
//    trickles a word at a time for minutes).
const IDLE_MS = 60 * 1000
const STREAM_MAX_MS = 5 * 60 * 1000
// Live claude runs of this plugin host at once, the --help checks and announcements included: ctx.processes allows 16
// per plugin, and a long reply has 5-8 pieces. More wait their turn, first come first served (a reply's pieces in
// order, so the earlier pieces of the earlier reply go first).
const MAX_RUNS = 4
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
function argvFor({ bin = 'claude', to, model, effort, stream = false, json = false, system = PROMPTS[to] }) {
  const argv = [bin, '-p', '--model', model]
  if (effort !== DEFAULT_EFFORT) argv.push('--effort', effort)
  argv.push('--safe-mode', '--restricted', '--strict-mcp-config', '--tools', '', '--permission-prompts', 'none', '--no-session-persistence')
  if (stream) argv.push('--output-format', 'stream-json', ...STREAM_FLAGS)
  else argv.push('--output-format', json ? 'json' : 'text')
  argv.push('--system-prompt', system)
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
  return kept ? (rest ? kept + ' ' + rest : kept) : rest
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
 * Returns { text } | { start: true } | { result: { error, text, usage } } | null.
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
    // The token counts, for the log and the checks: what a reply costs, never what it said.
    const u = o.usage && typeof o.usage === 'object' ? o.usage : {}
    const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0)
    const usage = { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens), costUsd: n(o.total_cost_usd) }
    return { result: { error, text: typeof o.result === 'string' ? o.result : null, usage } }
  }
  return null
}

/**
 * Slots for live runs: acquire(signal, { front }) resolves a release function once one of max is free, or null when
 * signal aborted first (a run queued for a reply that went stale never starts). front: before every waiting run (a
 * retry of a piece the voice will soon need). First come, first served otherwise.
 */
function createSlots(max) {
  let live = 0
  const queue = []
  function next() {
    while (live < max && queue.length) {
      const w = queue.shift()
      w.signal && w.signal.removeEventListener('abort', w.onAbort)
      live++
      let released = false
      w.resolve(() => {
        if (released) return
        released = true
        live--
        next()
      })
    }
  }
  function acquire(signal, { front = false } = {}) {
    if (signal && signal.aborted) return Promise.resolve(null)
    return new Promise((resolve) => {
      const w = { signal, resolve }
      w.onAbort = () => {
        const i = queue.indexOf(w)
        if (i >= 0) queue.splice(i, 1)
        resolve(null)
      }
      if (signal) signal.addEventListener('abort', w.onAbort, { once: true })
      if (front) queue.unshift(w)
      else queue.push(w)
      next()
    })
  }
  return { acquire, stats: () => ({ live, queued: queue.length }) }
}

/**
 * createTranslator({ spawn, cwd }): spawn is ctx.processes.spawn (argv, { cwd }). Every run takes a slot first (at most
 * maxRuns live at once for this host).
 * Every call takes gate too: async () => whether the run is still wanted, read before each spawn (wanted() below).
 *   translate(text, { to, model, effort, signal }) -> { ok: true, text } | { ok: false, reason }
 *   checkStream({ effort, signal }) -> null, or why a streamed run cannot go (once per reply: each check is a process)
 *   translateStream(text, { to, model, effort, signal, onText, checked, firstSentenceMs, front })
 *     -> { ok: true, text, said, firstMs, capped, usage } | { ok: false, reason, said, firstMs, usage }:
 *     onText(sentences) for each complete sentence (or several) as they arrive; checked: checkStream already passed;
 *     capBase: the length the 3x cap counts from (the text's own when left out); rest: what a capped run ends with.
 *   canFix(to) -> whether fixWords has a prompt for the language
 *   fixWords(text, { to, model, effort, signal }) -> { ok: true, text, fixed, usage } | { ok: false, reason, usage }
 */
function createTranslator({
  spawn,
  cwd,
  bin = 'claude',
  timeoutMs = TIMEOUT_MS,
  helpTimeoutMs = HELP_TIMEOUT_MS,
  idleMs = IDLE_MS,
  streamMaxMs = STREAM_MAX_MS,
  maxRuns = MAX_RUNS,
  mapMs = MAP_MS,
}) {
  const slots = createSlots(maxRuns)

  /**
   * A slot, or null when signal aborted first. The slot is granted in one tick and the waiting run resumes in a later
   * one: an abort between the two (a newer reply, Stop) would still spawn claude, so it is read again here.
   */
  async function granted(signal, front) {
    const release = await slots.acquire(signal, { front })
    if (release && signal && signal.aborted) {
      release()
      return null
    }
    return release
  }

  /**
   * A slot within ms of now (0: no bound): { release }, or { release: null, expired } when the bound ran out (or signal
   * aborted) first. A bound that should hold "from the call" (the first sentence, the word map) holds across the wait
   * for a slot too: with four slots shared by a window's replies, maps and announcements, that wait can be the longest
   * part.
   */
  async function slotWithin(signal, front, ms) {
    if (!ms) return { release: await granted(signal, front), expired: false }
    const ctl = new AbortController()
    const relay = () => ctl.abort()
    if (signal) {
      if (signal.aborted) ctl.abort()
      else signal.addEventListener('abort', relay, { once: true })
    }
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      ctl.abort()
    }, Math.max(1, ms))
    try {
      const release = await granted(ctl.signal, front)
      return { release, expired: !release && expired }
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', relay)
    }
  }

  /**
   * Whether the run is still wanted, read once a slot is in hand and just before claude is spawned: gate (the
   * host's, async) answers for what this window cannot see by its signal, a Stop or Pause all in another window
   * (the shared stop stamp). A run that waited for a slot through such a stop then never starts. A gate that throws
   * counts as wanted: the stop still reaches the voice through the worker.
   */
  async function wanted(gate, signal) {
    if (typeof gate === 'function') {
      let ok = true
      try {
        ok = (await gate()) !== false
      } catch {
        ok = true
      }
      if (!ok) return false
    }
    return !(signal && signal.aborted)
  }

  /** capture() in a slot; a run whose signal aborted while it waited resolves { aborted: true } and never starts. */
  async function captureInSlot(argv, opts) {
    // within: opts.timeoutMs counts from here, the wait for a slot included (the word map's bound).
    const t0 = Date.now()
    const { release, expired } = await slotWithin(opts.signal, opts.front === true, opts.within ? opts.timeoutMs : 0)
    if (expired) return { timedOut: true }
    if (!release) return { aborted: true }
    if (!(await wanted(opts.gate, opts.signal)) || (opts.signal && opts.signal.aborted)) {
      // Read again with no await before the spawn (capture spawns in the same tick): an abort that landed after
      // wanted() read the signal, in the ticks before this resumed, would otherwise still start claude.
      release()
      return { aborted: true }
    }
    if (opts.within && Date.now() - t0 >= opts.timeoutMs) {
      release() // the gate outlasted the bound: the run would start already late
      return { timedOut: true }
    }
    try {
      return await capture(spawn, argv, opts.within ? { ...opts, timeoutMs: Math.max(1, opts.timeoutMs - (Date.now() - t0)) } : opts)
    } finally {
      release()
    }
  }

  async function check(effort, signal, stream, gate) {
    // Checked before each translation (a reply's pieces share one): it takes well under a second (0.07 s measured),
    // and an update of Claude Code between two replies is then caught at once.
    const r = await captureInSlot([bin, '--help'], { cwd, timeoutMs: helpTimeoutMs, signal, gate })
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

  async function translate(text, { to, model, effort, signal, gate } = {}) {
    const pick = checkPick({ to, model, effort })
    if (!pick.ok) return { ok: false, reason: pick.reason }
    if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'nothing to translate' }
    const refused = await check(effort, signal, false, gate)
    if (refused) return { ok: false, reason: refused }
    const r = await captureInSlot(argvFor({ bin, to, model, effort }), { cwd, stdin: stdinFor(text, to), timeoutMs, signal, gate })
    if (r.spawnError) return { ok: false, reason: CLAUDE_HINT }
    if (r.aborted) return { ok: false, reason: 'cancelled' }
    if (r.timedOut) return { ok: false, reason: 'the translation took over ' + seconds(timeoutMs) + ' s' }
    if (r.code !== 0) return { ok: false, reason: exitReason(r.code, r.signal, r.stderr) }
    const out = oneLine(r.stdout)
    if (!out) return { ok: false, reason: 'claude answered nothing' }
    return { ok: true, text: capLength(out, MAX_GROWTH * text.length, REST[to]) }
  }

  async function checkStream({ effort, signal, gate } = {}) {
    return check(effort, signal, true, gate)
  }

  async function translateStream(text, { to, model, effort, signal, onText, checked = false, firstSentenceMs = timeoutMs, front = false, capBase, rest, gate } = {}) {
    const t0 = Date.now()
    const none = (reason) => ({ ok: false, reason, said: false, firstMs: null, usage: null })
    const pick = checkPick({ to, model, effort })
    if (!pick.ok) return none(pick.reason)
    if (typeof text !== 'string' || !text.trim()) return none('nothing to translate')
    if (!checked) {
      const refused = await check(effort, signal, true, gate)
      if (refused) return none(refused)
    }
    // The first-sentence bound counts from this call, the --help check and the wait for a slot included.
    const noFirst = 'no translated sentence within ' + seconds(firstSentenceMs) + ' s'
    const left = () => firstSentenceMs - (Date.now() - t0)
    if (firstSentenceMs && left() <= 0) return none(noFirst)
    const { release, expired } = await slotWithin(signal, front, firstSentenceMs ? left() : 0)
    if (expired) return none(noFirst)
    if (!release) return none('cancelled')
    if (!(await wanted(gate, signal)) || (signal && signal.aborted)) {
      release() // read again in the spawn's own tick, as captureInSlot does
      return none('cancelled')
    }
    if (firstSentenceMs && left() <= 0) {
      release() // the gate outlasted the bound: never start a run already past it
      return none(noFirst)
    }
    let child
    try {
      child = spawn(argvFor({ bin, to, model, effort, stream: true }), { cwd })
    } catch {
      release()
      return none(CLAUDE_HINT)
    }
    return new Promise((resolve) => {
      const parts = []
      let firstMs = null
      let why = null // our own reason to end the run early (a timer, the cap, a restart), or 'cancelled'
      let textStarted = false
      let streamed = '' // the deltas' text as it came, to compare with the result line's
      let result = null
      let err = ''
      let pending = Buffer.alloc(0)
      let finished = false
      // The 3x cap counts from capBase (a reply's piece passes a floor, so a short head that Russian words lengthen is
      // not cut) and ends with rest (a piece with more after it passes '': the next piece follows, not the screen).
      const sentences = createSentences({
        max: MAX_GROWTH * (Number.isFinite(capBase) ? capBase : text.length),
        rest: typeof rest === 'string' ? rest : REST[to],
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
      let idleTimer = null
      const armIdle = () => {
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => stop('no new text for ' + seconds(idleMs) + ' s'), idleMs)
      }
      armIdle()
      const firstTimer = firstSentenceMs ? setTimeout(() => stop(noFirst), Math.max(1, left())) : null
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
          streamed += ev.text
          armIdle() // any new text, a partial sentence too
          sentences.push(ev.text)
          if (sentences.capped) return stop('capped')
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
        release()
        clearTimeout(firstTimer)
        clearTimeout(maxTimer)
        clearTimeout(idleTimer)
        if (signal) signal.removeEventListener('abort', onAbort)
        if (pending.length && !why) onLine(pending.toString('utf8'))
        const said = sentences.count > 0
        const usage = result ? result.usage : null
        const fail = (reason) => resolve({ ok: false, reason, said, firstMs, usage })
        if (why === 'capped') return resolve({ ok: true, text: parts.join(' '), said, firstMs, capped: true, usage })
        if (why) return fail(why)
        if (exit && exit.code !== 0) return fail(exitReason(exit.code, exit.signal, err))
        if (result && result.error) return fail('claude reported an error (' + result.error + ')')
        // claude prints the result line last, after the whole answer: a clean exit without one (a crash that still
        // exited 0, a stream cut off) gave part of the answer at most, and its partial last sentence is not said.
        if (!result) return fail('claude ended without a result')
        // No delta came (an older claude that ignores --include-partial-messages): the result line has the text. Deltas
        // that stopped short of it: its tail is said, so the answer is said whole.
        if (!textStarted && result.text) sentences.push(result.text)
        else if (result.text) {
          // Compared with the whitespace made plain: the result line may space the answer otherwise than its deltas.
          const plain = (t) => t.replace(/\s+/g, ' ').trim()
          const got = plain(streamed)
          const whole = plain(result.text)
          if (whole.length > got.length && whole.startsWith(got)) sentences.push(whole.slice(got.length))
        }
        // A clean end: the partial last sentence is said too (on a failure it is dropped with the rest).
        sentences.end()
        if (!sentences.count) return fail('claude answered nothing')
        resolve({ ok: true, text: parts.join(' '), said: true, firstMs, capped: sentences.capped, usage })
      })
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        child.write(Buffer.from(stdinFor(text, to), 'utf8'))
        child.end()
      } catch {
        // the child already exited: its onExit says how
      }
    })
  }

  const canFix = (to) => Object.prototype.hasOwnProperty.call(MAP_PROMPTS, to)

  /**
   * The words of a translation the voice cannot read, said as words: one map call (MAP_PROMPTS) in a slot ahead of
   * the waiting runs (the voice is about to need it); the reply's --help check covers its flags. ok: false (the text
   * stays as it was) when it fails, times out or no line of its answer is accepted.
   */
  async function fixWords(text, { to, model, effort, signal, gate } = {}) {
    if (!canFix(to)) return { ok: false, reason: 'no word map for ' + to, usage: null }
    const words = mapWords(text)
    if (!words.length) return { ok: true, text, fixed: 0, usage: null }
    const stdin = fence(text) + '\n\nWords:\n' + words.join('\n')
    const argv = argvFor({ bin, to, model, effort, json: true, system: MAP_PROMPTS[to] })
    const r = await captureInSlot(argv, { cwd, stdin, timeoutMs: mapMs, within: true, signal, gate, front: true })
    if (r.spawnError) return { ok: false, reason: CLAUDE_HINT, usage: null }
    if (r.aborted) return { ok: false, reason: 'cancelled', usage: null }
    if (r.timedOut) return { ok: false, reason: 'the word map took over ' + seconds(mapMs) + ' s', usage: null }
    if (r.code !== 0) return { ok: false, reason: exitReason(r.code, r.signal, r.stderr), usage: null }
    const res = streamLine(String(r.stdout).trim()) // --output-format json prints the same result line, whole
    const result = res && res.result
    if (!result || result.error || typeof result.text !== 'string') return { ok: false, reason: 'the word map answered no result', usage: result ? result.usage : null }
    const map = parseMap(result.text, words)
    if (!map.size) return { ok: false, reason: 'the word map answered no usable line', usage: result.usage }
    return { ok: true, text: applyMap(text, map), fixed: map.size, usage: result.usage }
  }

  // firstSentenceMs: the bound a reply (lib/pieces.js) gives its first speech when the caller sets none.
  return { translate, checkStream, translateStream, canFix, fixWords, slots: slots.stats, firstSentenceMs: timeoutMs }
}

module.exports = {
  createTranslator,
  createSentences,
  streamLine,
  fence,
  STREAM_FLAGS,
  IDLE_MS,
  MAX_RUNS,
  REMINDERS,
  MAP_PROMPTS,
  stdinFor,
  unreadableIn,
  mapWords,
  parseMap,
  applyMap,
  createSlots,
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
