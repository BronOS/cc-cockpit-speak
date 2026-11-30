'use strict'
// Markdown to the text a voice says: the prototype's cleanup rules (claude-config speak.py, to_speech), ported
// rule for rule. Not a summary: Apple's on-device model was tried as one and changed the meaning in 3 of 3
// replies, so a reply is read in full after this deterministic cleanup. Splitting into pieces for the voice
// (the first sentence alone, for a fast first sound) is the worker's, not this module's.
//
// Port notes. Python's \w and \s are Unicode; JS's \w is ASCII even with the u flag, so W below is the
// Unicode word class (letters, digits, underscore). Python checked unicodedata.name(ch) for "LATIN"; here that is
// \p{Script=Latin}. Every regex that touches non-ASCII text has the u flag.

/** Where a dropped commit id was: the filler words left hanging before it go too (inline). */
const GONE = '\x00'
const W = '[\\p{L}\\p{N}_]'
const HEX_ID = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g
const HEX_FULL = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/
const CODE_EXT = /\.(md|ts|tsx|js|mjs|cjs|py|json|jsonl|sh|ya?ml|txt|toml|html|css|plist)$/i

// The English voice spells other scripts letter by letter (4 words of Russian took 17 s), so a quoted or bare run
// of Cyrillic (the person's own words, quoted back) is named instead; other scripts and emoji go. When the text is
// about to be translated into Russian, Cyrillic stays as it is (keepRussian).
const CYRILLIC = /["“«„']?\p{Script=Cyrillic}+(?:[\s,.!?'’-]+\p{Script=Cyrillic}+)*["”»']?/gu
const DROP_MARK = /[\p{So}\p{Mn}\p{Cf}]/u
const LETTER = /\p{L}/u
const LATIN = /\p{Script=Latin}/u
const CYRILLIC_LETTER = /\p{Script=Cyrillic}/u

const isUpper = (s) => s === s.toUpperCase() && s !== s.toLowerCase()

function foreign(text, keepRussian) {
  if (!keepRussian) text = text.replace(CYRILLIC, 'the Russian words')
  let kept = ''
  for (const ch of text) {
    if (DROP_MARK.test(ch)) continue // emoji and marks, variation selectors, zero-width joiners
    if (LETTER.test(ch) && ch.codePointAt(0) > 0x24f && !LATIN.test(ch) && !(keepRussian && CYRILLIC_LETTER.test(ch))) continue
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

const SYMBOLS = [
  ['›', ','],
  ['→', ' to '],
  ['->', ' to '],
  ['—', ', '],
  ['–', ' to '],
  ['&', ' and '],
]

function inline(text, keepRussian) {
  let s = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links keep their text
  s = s.replace(/`([^`]*)`/g, (_, c) => codeWords(c))
  s = s.replace(/<?https?:\/\/[^\s>)]+>?/g, 'a link')
  s = s.replace(/(\*\*|__)(.+?)\1/g, '$2')
  s = s.replace(new RegExp('(?<![\\p{L}\\p{N}_*])\\*(?!\\s)(.+?)(?<!\\s)\\*(?![\\p{L}\\p{N}_*])', 'gu'), '$1')
  s = s.replace(new RegExp('(?<!' + W + ')_(?!\\s)(.+?)(?<!\\s)_(?!' + W + ')', 'gu'), '$1')
  s = s.replace(HEX_ID, GONE)
  // "master is now at 4967b49." would leave "is now at." hanging: drop the filler words right before a dropped id
  s = s.replace(new RegExp('(?:\\s+(?:and|is|was|now|at|as|commit))*\\s*' + GONE, 'g'), '')
  s = s.replace(/(?<!\S)\S*\/\S+/gu, (m) => (looksLikePath(m) ? pathWords(m) : m))
  s = s.replace(new RegExp('(?<=' + W + ')/(?=' + W + ')', 'gu'), ' or ') // and/or, Heart/Emma
  s = s.replace(/<([^<>]{1,40})>/g, '$1') // <name> placeholders
  for (const [a, b] of SYMBOLS) s = s.split(a).join(b)
  s = s.replace(/~\s?(?=\d)/g, 'about ')
  s = s.replace(/\(\s*[,;]?\s*\)/g, '') // "(4967b49)" once the id is gone
  s = foreign(s.replace(/[*#`|]/g, ''), keepRussian)
  s = s.replace(/\s+([.,;:!?])/gu, '$1')
  return s.replace(/\s{2,}/gu, ' ').trim()
}

function sentence(text) {
  text = text.trim()
  if (!text) return ''
  if (text.endsWith(':')) return text.slice(0, -1) + '.'
  return '.!?'.includes(text[text.length - 1]) ? text : text + '.'
}

/**
 * Markdown to the paragraphs to say. Every list item and heading is a sentence of its own; a code block or a
 * table is one "See the ... on screen." keepRussian: the text goes to the translator next, so Cyrillic stays.
 */
function toSpeech(markdown, { keepRussian = false } = {}) {
  const out = []
  const para = []
  let fence = null
  let inTable = false
  const flush = () => {
    if (para.length) {
      out.push(sentence(para.join(' ')))
      para.length = 0
    }
  }
  const note = (text) => {
    if (!out.length || out[out.length - 1] !== text) out.push(text)
  }
  for (const line of String(markdown).split(/\r\n|\r|\n/)) {
    const s = line.trim()
    if (fence) {
      if (s.startsWith(fence)) fence = null
      continue
    }
    const m = /^(```|~~~)/.exec(s)
    if (m) {
      flush()
      fence = m[1]
      note('See the code on screen.')
      continue
    }
    if (s.startsWith('|')) {
      if (!inTable) {
        flush()
        note('See the table on screen.')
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
      const said = sentence(inline(item[1], keepRussian))
      if (said) out.push(said)
      continue
    }
    para.push(inline(s.replace(/^[> ]+/, ''), keepRussian))
  }
  flush()
  return out.filter((p) => p && p !== '.')
}

/** What a reply ends with when it was cut for speech (the person reads the rest). */
const REST = 'The rest is on screen.'
/** A reply is read for this many cleaned characters, then REST. */
const MAX_SPOKEN_CHARS = 6000

/**
 * The paragraphs joined for the voice, cut at a sentence boundary within max characters, then REST. cut: the
 * reply was longer (or already cut by the app, truncated), so REST was added.
 */
function limitSpeech(paragraphs, { max = MAX_SPOKEN_CHARS, truncated = false } = {}) {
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
    for (const s of p.split(/(?<=[.!?])\s+/)) {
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
  if (cut) kept.push(REST)
  return { text: kept.join('\n'), cut }
}

module.exports = { toSpeech, limitSpeech, inline, codeWords, pathWords, REST, MAX_SPOKEN_CHARS }
