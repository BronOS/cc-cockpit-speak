'use strict'
// Which language a text is in, so its voice can be picked: one of lib/languages.js's codes. On this computer, with no
// model and no dependency: letters counted by script, then short function words. Speak no longer translates (0.2.0),
// so this is the only thing that decides the voice; a wrong pick reads the text with the wrong accent, never loses it.
//
// The rule for replies (detectLang):
//  1. Letters by script (scriptLang). Cyrillic at least 30% of all letters is Russian; Devanagari at least 30% is
//     Hindi. A mark counts with the letter it follows: Hindi's vowel signs and virama are marks, and counted as
//     nothing a Hinglish reply ("मैंने race condition fix कर दी है") fell under 30% and was read in English. 30% and
//     not a majority: an English announcement template with a Russian mail subject ("Mail from Anna: договор
//     подписан.") goes to the Russian voice, which reads the English words acceptably, while the English voice could
//     only say "the Russian words"; an English reply quoting a short Russian phrase stays English. A Russian reply
//     full of English identifiers stays Russian.
//  2. Otherwise function words (a fixed list per language below, whole words, any case) for English, Spanish, French,
//     Italian and Portuguese. The top language wins when it has at least MIN_HITS hits and, against every other
//     language, at least RATIO times its hits, counting only the words that tell the two apart (a word both lists
//     share, SHARED, is left out of that one comparison). MIN_HITS 2: one stray word ("ya", "et al.") is never
//     enough, while a short real sentence in Spanish ("El archivo ya está listo.") has two. RATIO 2: on the tests'
//     one- and two-sentence replies a language hits its own list 2 to 7 times and any other list 0 or 1 times, so
//     twice is a clear margin, and a text mixing two of them about equally stays English.
//  3. Anything else (no letters, a few words, a tie) is English: the default voice, and what the English install has.
// Announcements take step 1 alone (scriptLang): their templates are English (lib/announce.js), so a Spanish mail
// subject must not hand "Mail from" to the Spanish voice.
//
// The lists hold only words that are common in their language and not common in the others or in English technical
// text: "de", "que", "la", "en", "un", "se", "para", "por", "il" and the like are shared by several of these
// languages, and "on", "in", "as", "do", "um", "no", "os", "com", "em", "es", "ci", "io", "per", "come", "son" are
// English words or tech terms (OS, .com, CSS em, ES modules, CI, socket.io) too: "What do I do next?" must stay
// English. Single letters are left out of every list: "y" is a variable or an axis in English ("Plot x vs y."), and
// "é", "è" are as easily a stray accent. Common words of Spanish and Portuguese alike are in SHARED, not in either
// list: counted for one of the two, "está" made "El servidor está en la red." Portuguese.

const SHARE = 0.3
const MIN_HITS = 2
const RATIO = 2

const WORDS = {
  en: [
    'the', 'and', 'is', 'are', 'was', 'were', 'of', 'to', 'that', 'this', 'it', 'with', 'for', 'not', 'you', 'be',
    'have', 'has', 'from', 'by', 'at', 'or', 'but', 'what', 'which', 'will', 'can', 'there', 'they', 'we', 'an', 'if',
    'does', 'would', 'should', 'been', 'these', 'then', 'than', 'just', 'into', 'now', 'how', 'why', 'when', 'your', 'my',
  ],
  es: [
    'el', 'los', 'las', 'su', 'sus', 'pero', 'más', 'hay', 'también', 'muy', 'cuando', 'puede', 'ya', 'ahora',
    'eso', 'ese', 'esa', 'esto', 'estos', 'aquí', 'donde', 'hace', 'tiene', 'sí', 'qué', 'así', 'cómo',
    'hasta', 'mucho', 'ellos', 'usted', 'hemos', 'fue', 'otro', 'otra', 'yo', 'están', 'pueden',
  ],
  fr: [
    'le', 'les', 'des', 'du', 'est', 'et', 'pas', 'une', 'dans', 'pour', 'avec', 'sur', 'qui', 'ce', 'cette', 'sont',
    'nous', 'vous', 'ils', 'elle', 'je', 'aussi', 'très', 'être', 'avoir', 'été', 'peut', 'tout', 'comme', 'où', 'ça',
    'au', 'aux', 'leur', 'ne', 'fait', 'sans', 'cela', 'ces', 'sa', 'ses', 'qu', 'déjà', 'alors',
  ],
  it: [
    'di', 'che', 'gli', 'della', 'delle', 'dei', 'degli', 'nella', 'nel', 'sono', 'questo', 'questa', 'questi',
    'quello', 'quella', 'anche', 'più', 'perché', 'molto', 'tutto', 'essere', 'hanno', 'alla', 'dalla', 'sul', 'sulla',
    'ancora', 'già', 'poi', 'dove', 'ogni', 'stato', 'abbiamo', 'può', 'fare', 'allo', 'dello', 'nelle', 'tutti',
  ],
  'pt-br': [
    'não', 'uma', 'na', 'nas', 'ao', 'também', 'isso', 'isto', 'muito', 'você', 'vocês', 'são',
    'seu', 'sua', 'seus', 'suas', 'pela', 'foi', 'tem', 'já', 'então', 'onde', 'aqui', 'nós', 'eles', 'ela',
    'ele', 'agora', 'ainda', 'depois', 'só', 'bem', 'estão', 'pode', 'tudo', 'eu', 'sem', 'até', 'qual', 'meu',
    'minha', 'vai', 'essa', 'esse',
  ],
}
// Common in both languages of a pair: each counts for both, and is left out when those two are compared. Some are one
// word in both ("está", "nada"), some two that are spelt alike: "dos" (Spanish "two", Portuguese "of the"), "das"
// ("you give", "of the"), "da" ("gives", "of the"), "pelo" ("hair", "by the"). Both lists were checked for others.
const SHARED = [{ langs: ['es', 'pt-br'], words: ['está', 'nada', 'algo', 'estas', 'dos', 'das', 'da', 'pelo'] }]
const SETS = Object.fromEntries(Object.entries(WORDS).map(([code, list]) => [code, new Set(list)]))
const SHARED_SETS = SHARED.map(({ langs, words }) => ({ langs, words: new Set(words) }))

const CYRILLIC = /\p{Script=Cyrillic}/u
const DEVANAGARI = /\p{Script=Devanagari}/u
const LETTER = /\p{L}/u
const MARK = /\p{M}/u
// A word: letters and the marks that belong to them. JS's \b is ASCII-only, so "está" or "più" would never match
// whole-word with it; splitting on non-letters and looking words up in a Set does.
const WORD = /[\p{L}\p{M}]+/gu

/**
 * Letter counts by script: { letters, cyrillic, devanagari }. A mark (a vowel sign, a virama, a decomposed accent)
 * counts as a letter of the script of the letter it follows; one after no letter is not counted.
 */
function scripts(text) {
  let letters = 0
  let cyrillic = 0
  let devanagari = 0
  let last = null // the script of the letter just counted: 'cyrillic', 'devanagari', 'other', or null after a non-letter
  for (const ch of text) {
    if (LETTER.test(ch)) last = CYRILLIC.test(ch) ? 'cyrillic' : DEVANAGARI.test(ch) ? 'devanagari' : 'other'
    else if (!MARK.test(ch) || !last) {
      last = null
      continue
    }
    letters++
    if (last === 'cyrillic') cyrillic++
    else if (last === 'devanagari') devanagari++
  }
  return { letters, cyrillic, devanagari }
}

/** Function-word hits: { own: per language, its own list's; shared: per SHARED entry }. */
function counts(text) {
  const own = Object.fromEntries(Object.keys(SETS).map((code) => [code, 0]))
  const shared = SHARED_SETS.map(() => 0)
  for (const m of text.normalize('NFC').matchAll(WORD)) {
    const w = m[0].toLowerCase()
    for (const code in SETS) if (SETS[code].has(w)) own[code]++
    SHARED_SETS.forEach((g, i) => {
      if (g.words.has(w)) shared[i]++
    })
  }
  return { own, shared }
}

/** Function-word hits per language, { en, es, fr, it, 'pt-br' }: its own list's plus the words it shares. */
function hits(text) {
  const { own, shared } = counts(text)
  const out = { ...own }
  SHARED_SETS.forEach((g, i) => {
    for (const code of g.langs) out[code] += shared[i]
  })
  return out
}

/** The hits of the words both a and b count: they tell neither from the other. */
function common(shared, a, b) {
  let n = 0
  SHARED_SETS.forEach((g, i) => {
    if (g.langs.includes(a) && g.langs.includes(b)) n += shared[i]
  })
  return n
}

/** The script rule alone: 'ru', 'hi' or 'en'. What an announcement (an English template) is read in. */
function scriptLang(text) {
  const s = scripts(typeof text === 'string' ? text : '')
  if (!s.letters) return 'en'
  if (s.cyrillic / s.letters >= SHARE) return 'ru'
  if (s.devanagari / s.letters >= SHARE) return 'hi'
  return 'en'
}

/** The language code of a reply's text (lib/languages.js): 'en' unless the text clearly says otherwise. */
function detectLang(text) {
  const t = typeof text === 'string' ? text : ''
  const byScript = scriptLang(t)
  if (byScript !== 'en') return byScript
  const c = counts(t)
  const total = hits(t)
  const [top, n] = Object.entries(total).sort((a, b) => b[1] - a[1])[0]
  if (n < MIN_HITS) return 'en'
  for (const code in total) {
    if (code === top) continue
    const both = common(c.shared, top, code)
    const mine = n - both
    const theirs = total[code] - both
    if (mine < RATIO * theirs || mine <= theirs) return 'en'
  }
  return top
}

module.exports = { detectLang, scriptLang, hits, scripts, WORDS, SHARED, SHARE, MIN_HITS, RATIO }
