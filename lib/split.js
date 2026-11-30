'use strict'
// How a reply is cut into pieces for translation: the one place that decides it, so a quality result changes this
// file only.
//
// Why pieces: Haiku thinks before its first word, and the thinking grows with the text (17-22 s on replies of 2,200
// characters, measured 2026-11-30). Why two at most: blind reviews of small pieces (about 500 characters each) found
// 15-23 major errors on 20 replies against 2-3 for whole replies (a piece translated a context it was given, added
// "translation notes", lost a list's lead-in), and a context per piece made it worse. A short head translated alone
// starts the voice soon, and the rest as one whole call, started at the same moment, is done before the voice has
// read the head (on 20 replies: first sound after 2-11 s, no silent gap).
//
// The rule: paragraphs are the lines of the cleaned source, except that a line starting with a lowercase letter
// continues the one before it (a list's items after their lead-in), so it never starts a piece. A reply under
// SHORT_MAX characters is one piece. Otherwise the head is the first paragraphs until it reaches HEAD_MIN characters
// (about 20 seconds of speech), never past HEAD_MAX, and the rest is the second piece. A first paragraph over
// HEAD_MAX is cut at its sentence ends (the worker's own: .!?। then a space): the head is its sentences up to the last
// end at or under HEAD_CUT (its first sentence when even that is longer), and the rest of it opens the second piece.
// What each piece's claude run gets is pieceInput's to say: its text alone.

const SHORT_MAX = 600
const HEAD_MIN = 300
const HEAD_MAX = 700
const HEAD_CUT = 500

/** The pieces of a cleaned reply, in order and with every word of it; [] for nothing to say. */
function splitReply(source) {
  const paragraphs = []
  for (const line of String(source).split('\n')) {
    const p = line.trim()
    if (!p) continue
    if (paragraphs.length && /^\p{Ll}/u.test(p)) paragraphs[paragraphs.length - 1] += '\n' + p
    else paragraphs.push(p)
  }
  if (!paragraphs.length) return []
  const whole = paragraphs.join('\n')
  if (whole.length < SHORT_MAX) return [whole]
  if (paragraphs[0].length > HEAD_MAX) {
    const sentences = paragraphs[0].split(/(?<=[.!?।])\s+/)
    let head = sentences[0]
    let k = 1
    while (k < sentences.length && head.length + 1 + sentences[k].length <= HEAD_CUT) head += ' ' + sentences[k++]
    const rest = [sentences.slice(k).join(' '), ...paragraphs.slice(1)].filter(Boolean)
    return rest.length ? [head, rest.join('\n')] : [head]
  }
  let head = paragraphs[0]
  let i = 1
  while (i < paragraphs.length && head.length < HEAD_MIN && head.length + 1 + paragraphs[i].length <= HEAD_MAX) head += '\n' + paragraphs[i++]
  return i < paragraphs.length ? [head, paragraphs.slice(i).join('\n')] : [head]
}

/** What piece i's run translates: { text }. */
function pieceInput(pieces, i) {
  return { text: pieces[i] }
}

module.exports = { splitReply, pieceInput, SHORT_MAX, HEAD_MIN, HEAD_MAX, HEAD_CUT }
