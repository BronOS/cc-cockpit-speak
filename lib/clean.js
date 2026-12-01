'use strict'
// Markdown to the text a voice says: the prototype's cleanup rules (claude-config speak.py, to_speech), ported
// rule for rule. Not a summary: Apple's on-device model was tried as one and changed the meaning in 3 of 3
// replies, so a reply is read in full after this deterministic cleanup. Splitting into pieces for the voice
// (the first sentence alone, for a fast first sound) is the worker's, not this module's.
//
// The text is read in its own language (lib/detect.js picks it from prose(), before this cleanup), so the cleanup
// takes that language: the notes Speak adds (a code block, a table, the rest on screen) are said in it, and the
// letters of its script are kept beside Latin ones. The rewrites that put English words in (an arrow or a range dash
// as "to", & as "and", / as "or", a URL as "a link", the filler words before a dropped commit id) are English's only:
// in another language the symbol is left as written or becomes a pause, and a URL is left out. ~ before a number is
// the language's own word for "about" (lib/languages.js about): dropped, "~5 s" said "5 s" is a different claim.
// A paragraph with no letter or digit left (a reply in a script no voice reads, only emoji) is not said at all.
//
// Port notes. Python's \w and \s are Unicode; JS's \w is ASCII even with the u flag, so W below is the
// Unicode word class (letters, digits, underscore). Python checked unicodedata.name(ch) for "LATIN"; here that is
// \p{Script=Latin}. Every regex that touches non-ASCII text has the u flag.

/** Where a dropped commit id was: the filler words left hanging before it go too (inline). */
const LANG = require('./languages')

const GONE = '\x00'
const W = '[\\p{L}\\p{N}_]'
const HEX_ID = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g
const HEX_FULL = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/
const CODE_EXT = /\.(md|ts|tsx|js|mjs|cjs|py|json|jsonl|sh|ya?ml|txt|toml|html|css|plist)$/i

// A voice reads Latin letters and its own language's script (lib/languages.js script); other scripts and emoji go.
// Kokoro's Latin-script voices spell Cyrillic letter by letter (4 words of Russian took 17 s), so there a quoted or
// bare run of Cyrillic (the person's own words, quoted back) is named instead (the language's russianWords).
// lg null is prose(): every script kept, for the language detector.
const CYRILLIC = /["“«„']?\p{Script=Cyrillic}+(?:[\s,.!?'’-]+\p{Script=Cyrillic}+)*["”»']?/gu
// Emoji, marks (variation selectors, combining accents), zero-width joiners. A mark of the kept script stays: Hindi's
// vowel signs and virama are marks, and without them Devanagari is unreadable.
const DROP_MARK = /[\p{So}\p{M}\p{Cf}]/u
const LETTER = /\p{L}/u
const LATIN = /\p{Script=Latin}/u
const SCRIPT = { Cyrillic: /\p{Script=Cyrillic}/u, Devanagari: /\p{Script=Devanagari}/u }

// Private: stands in for a language's russianWords inside the cleanup; stripped from the input first.
const RU_MARK = '\u0001'

const isUpper = (s) => s === s.toUpperCase() && s !== s.toLowerCase()

function foreign(text, lg) {
  if (!lg) return text.replace(/[\p{So}\p{Cf}]/gu, '')
  const own = lg.script ? SCRIPT[lg.script] : null
  // Quotes and all; for Hindi nothing. RU_MARK stands in for the words until the paragraphs are done, so only what
  // Speak put in is collapsed (collapseRussianWords), never the same words the author wrote.
  if (lg.script !== 'Cyrillic') text = text.replace(CYRILLIC, lg.russianWords ? RU_MARK : '')
  let kept = ''
  for (const ch of text) {
    if (own && own.test(ch)) {
      kept += ch
      continue
    }
    if (DROP_MARK.test(ch)) continue
    if (LETTER.test(ch) && ch.codePointAt(0) > 0x24f && !LATIN.test(ch)) continue
    kept += ch
  }
  return kept
}

/** A path or file name as it is said: its last part, no line number, no source-file extension. */
function pathWords(token) {
  const trail = /[.,;:!?)]*$/.exec(token)[0] // sentence punctuation after a bare path stays
  let core = trail ? token.slice(0, token.length - trail.length) : token
  core = core.replace(/:\d+(?::\d+)?$/, '')
  const stripped = core.replace(/\/+$/, '')
  let name = stripped.slice(stripped.lastIndexOf('/') + 1) || core
  name = name.replace(CODE_EXT, '').replace(/_/g, ' ')
  if (name.length > 3 && isUpper(name)) name = name.toLowerCase() // CLAUDE, SKILL, README: a word, not letters
  return name + trail
}

function looksLikePath(token) {
  return (
    ['/', '~/', './', '../'].some((p) => token.startsWith(p)) ||
    (token.match(/\//g) || []).length >= 2 ||
    CODE_EXT.test(token.split(':')[0])
  )
}

/** An inline code span as words: a path is its file name, an id is nothing, a command keeps its words. */
function codeWords(code) {
  code = code.trim()
  if (HEX_FULL.test(code)) return GONE
  if (!code.includes(' ') && (code.includes('/') || looksLikePath(code))) return pathWords(code)
  const words = []
  for (let word of code.split(/\s+/)) {
    word = word.replace(/^-+/, '') // --no-stream reads as "no-stream"
    if (looksLikePath(word) || word.includes('/')) word = pathWords(word)
    words.push(word.replace(/_/g, ' '))
  }
  const text = words.filter((w) => w).join(' ')
  return text.length > 3 && isUpper(text.replace(/ /g, '')) ? text.toLowerCase() : text
}

// Symbols as they are said: English's words, and for every other language (and prose) only pauses: the range dash and
// & are left as written there.
const SYMBOLS = {
  en: [
    ['›', ','],
    ['→', ' to '],
    ['->', ' to '],
    ['—', ', '],
    ['–', ' to '],
    ['&', ' and '],
  ],
  other: [
    ['›', ','],
    ['→', ', '],
    ['->', ', '],
    ['—', ', '],
  ],
}

function inline(text, lg) {
  const en = !!lg && lg.code === 'en'
  let s = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links keep their text
  // prose() (lg null) drops code spans and paths outright: their words are code, and a Russian reply full of commands
  // would fall under the detector's 30% of Cyrillic and be read as English.
  // A code span opens with a run of backticks and closes with a run of the same length (CommonMark): ``a`b`` is one
  // span. With single backticks only, ``npm run x`` was read as two empty spans around prose, and a long command made
  // a Russian reply less than 30% Cyrillic. A run with no closing match stays text (its backticks go below).
  s = s.replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, run, c) => (lg ? codeWords(c) : ''))
  s = s.replace(/<?https?:\/\/[^\s>)]+>?/g, en ? 'a link' : '')
  s = s.replace(/(\*\*|__)(.+?)\1/g, '$2')
  s = s.replace(new RegExp('(?<![\\p{L}\\p{N}_*])\\*(?!\\s)(.+?)(?<!\\s)\\*(?![\\p{L}\\p{N}_*])', 'gu'), '$1')
  s = s.replace(new RegExp('(?<!' + W + ')_(?!\\s)(.+?)(?<!\\s)_(?!' + W + ')', 'gu'), '$1')
  s = s.replace(HEX_ID, GONE)
  // "master is now at 4967b49." would leave "is now at." hanging: drop the filler words right before a dropped id
  s = s.replace(new RegExp((en ? '(?:\\s+(?:and|is|was|now|at|as|commit))*' : '') + '\\s*' + GONE, 'g'), '')
  s = s.replace(/(?<!\S)\S*\/\S+/gu, (m) => (looksLikePath(m) ? (lg ? pathWords(m) : '') : m))
  if (!lg) s = s.replace(/(?<!\S)\S+\.\S+/gu, (m) => (looksLikePath(m.replace(/[.,;:!?)]+$/, '')) ? '' : m)) // clean.js
  s = s.replace(new RegExp('(?<=' + W + ')/(?=' + W + ')', 'gu'), en ? ' or ' : ' ') // and/or, Heart/Emma
  s = s.replace(/<([^<>]{1,40})>/g, '$1') // <name> placeholders
  for (const [a, b] of SYMBOLS[en ? 'en' : 'other']) s = s.split(a).join(b)
  // Any decimal digit (Hindi's ५ too), and the word stands apart from what was glued to the ~ ("ETA~5").
  s = s.replace(/([\p{L}\p{N}]?)~\s?(?=\p{Nd})/gu, (_, before) => before + (before ? ' ' : '') + (lg ? lg.about + ' ' : ''))
  s = s.replace(/\(\s*[,;]?\s*\)/g, '') // "(4967b49)" once the id is gone
  s = foreign(s.replace(/[*#`|]/g, ''), lg)
  s = s.replace(/\s+([.,;:!?])/gu, '$1')
  return s.replace(/\s{2,}/gu, ' ').trim()
}

// A sentence's end: Hindi's danda (।) too, so a Hindi sentence never gets a full stop after it, and one Speak ends
// itself ends with a danda in Devanagari.
const ENDS = '.!?।'

function sentence(text, lg) {
  text = text.trim()
  if (!text) return ''
  const stop = lg && lg.script === 'Devanagari' ? '।' : '.'
  if (text.endsWith(':')) return text.slice(0, -1) + stop
  return ENDS.includes(text[text.length - 1]) ? text : text + stop
}

/** The language's row (lib/languages.js); an unknown code is English. */
const langOf = (code) => LANG.of(code) || LANG.of('en')

/**
 * Markdown to the paragraphs to say, in lang (a lib/languages.js code, English by default). Every list item and
 * heading is a sentence of its own; a code block or a table is one note, in lang ("See the code on screen.").
 */
function toSpeech(markdown, { lang = 'en' } = {}) {
  return paragraphs(markdown, langOf(lang))
}

/**
 * The text to detect a language from (lib/detect.js): the same cleanup with every script kept and nothing added (no
 * notes, no English words for symbols), so code, paths and URLs never vote and the notes never vote English.
 */
function prose(markdown) {
  return paragraphs(markdown, null).join('\n')
}

function paragraphs(markdown, lg) {
  const out = []
  const para = []
  let fence = null
  let inTable = false
  // A paragraph's lines are cleaned together: an inline code span may run over lines (CommonMark), and cleaned line
  // by line its command leaked into prose and could take a Russian reply under the detector's 30%.
  const flush = () => {
    if (para.length) {
      out.push(sentence(inline(para.join(' '), lg), lg))
      para.length = 0
    }
  }
  const note = (text) => {
    if (lg && (!out.length || out[out.length - 1] !== text)) out.push(text)
  }
  // Composed letters: a decomposed "é" would lose its accent with the marks dropped.
  for (const line of String(markdown).normalize('NFC').split(RU_MARK).join('').split(/\r\n|\r|\n/)) {
    const s = line.trim()
    if (fence) {
      if (closesFence(s, fence)) fence = null
      continue
    }
    // A fence opens with three or more backticks or tildes and an info string; a backtick fence's info string has no
    // backtick (CommonMark), so "```npm test``` runs it" is a code span, not a fence swallowing what follows.
    const m = /^(`{3,}|~{3,})(.*)$/.exec(s)
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      flush()
      fence = m[1]
      note(lg && lg.codeNote)
      continue
    }
    if (s.startsWith('|')) {
      if (!inTable) {
        flush()
        note(lg && lg.tableNote)
        inTable = true
      }
      continue
    }
    inTable = false
    if (!s) {
      flush()
      continue
    }
    const item = /^(?:#{1,6}|[-*+]|\d+[.)])\s+(.*)$/.exec(s)
    if (item) {
      flush()
      const said = sentence(inline(item[1], lg), lg)
      if (said) out.push(said)
      continue
    }
    para.push(s.replace(/^[> ]+/, ''))
  }
  flush()
  return collapseRussianWords(out, lg).filter((p) => SAYABLE.test(p))
}

/** A fence closes on a line of its own character only, at least as long as the run that opened it. */
function closesFence(s, fence) {
  const run = /^(`+|~+)$/.exec(s)
  return !!run && run[1][0] === fence[0] && run[1].length >= fence.length
}

// Something a voice can say: a letter or a digit. "完成了，测试都通过了。" read in English is "，。." once its script is
// dropped, which Kokoro was handed as a sentence.
const SAYABLE = /[\p{L}\p{N}]/u

/**
 * A Russian text read by another voice (Russian not installed) is "the Russian words" per sentence and per paragraph:
 * said over and over. A run of them with only punctuation between becomes one, and a paragraph that is only that
 * after another such paragraph goes. Only Speak's own (RU_MARK) collapse; they become the words here.
 */
function collapseRussianWords(paras, lg) {
  if (!lg || !lg.russianWords) return paras
  const run = new RegExp(RU_MARK + '(?:[\\s\\p{P}]+' + RU_MARK + ')+', 'gu')
  const only = (p) => p.includes(RU_MARK) && !SAYABLE.test(p.split(RU_MARK).join(''))
  const out = []
  let last = null
  for (let p of paras) {
    p = p.replace(run, RU_MARK)
    if (only(p) && last !== null && only(last)) continue
    last = p
    out.push(p)
  }
  return out.map((p) => p.split(RU_MARK).join(lg.russianWords))
}

/** What an English reply ends with when it was cut for speech (the person reads the rest); each language has its own. */
const REST = LANG.of('en').rest
/** A reply is read for this many cleaned characters, then REST. */
const MAX_SPOKEN_CHARS = 6000

/**
 * The paragraphs joined for the voice, cut at a sentence boundary within max characters, then the language's "rest
 * is on screen". cut: the reply was longer (or already cut by the app, truncated), so that sentence was added.
 */
function limitSpeech(paragraphs, { max = MAX_SPOKEN_CHARS, truncated = false, lang = 'en' } = {}) {
  const kept = []
  let used = 0
  let cut = false
  for (const p of paragraphs) {
    const add = (used ? 1 : 0) + p.length
    if (used + add <= max) {
      kept.push(p)
      used += add
      continue
    }
    // The paragraph does not fit whole: keep its sentences that do, then stop.
    const parts = []
    for (const s of p.split(/(?<=[.!?।])\s+/)) {
      const n = (used || parts.length ? 1 : 0) + s.length
      if (used + n > max) break
      parts.push(s)
      used += n
    }
    if (parts.length) kept.push(parts.join(' '))
    cut = true
    break
  }
  if (truncated) cut = true
  if (cut) kept.push(langOf(lang).rest)
  return { text: kept.join('\n'), cut }
}

module.exports = { toSpeech, prose, limitSpeech, inline, codeWords, pathWords, REST, MAX_SPOKEN_CHARS }
