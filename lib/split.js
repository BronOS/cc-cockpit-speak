'use strict'
// How a reply is cut into pieces for translation: the one place that decides it, so a quality result (a size, a
// context for each piece) changes this file only.
//
// Why pieces: Haiku thinks before its first word, and the thinking grows with the text (17-22 s on replies of 2,200
// characters, measured 2026-11-30). Cut into pieces translated in parallel, the first sound came after 1.6-6.3 s on
// the same replies, every piece was done in 9-16 s while the voice needs 3-4 minutes, and the openings were kept.
//
// The rule: paragraphs are the lines of the cleaned source, except that a line starting with a lowercase letter
// continues the one before it (a list's items after their lead-in: cut from it, a piece lost what they are about and
// a blind review found the lead-in lost), so it never starts a piece, and such a joined paragraph is never cut. The
// first piece is the first paragraph, short so the
// first sound comes soon; when it is under FIRST_MIN characters the next paragraphs join it while it stays within
// FIRST_MAX (a one-line greeting alone would be a wasted call). After it, paragraphs are grouped up to PIECE_MAX. A
// paragraph over PIECE_MAX is cut at sentence ends, the worker's own (.!?। then a space), and a sentence over it at
// its last space. What each piece's claude run gets is pieceInput's to say: its text alone today (a context from the
// piece before it, not to be translated, is being measured and would be given there).

const FIRST_MIN = 150
const FIRST_MAX = 300
const PIECE_MAX = 500

/** Parts of at most max characters: whole sentences grouped, a sentence longer than max cut at its last space. */
function sentenceGroups(paragraph, max) {
  const sentences = paragraph.split(/(?<=[.!?।])\s+/).filter((s) => s.trim())
  const bounded = []
  for (let s of sentences) {
    while (s.length > max) {
      let at = s.lastIndexOf(' ', max)
      if (at <= 0) at = max
      bounded.push(s.slice(0, at).trim())
      s = s.slice(at).trim()
    }
    if (s) bounded.push(s)
  }
  const out = []
  for (const s of bounded) {
    if (out.length && out[out.length - 1].length + 1 + s.length <= max) out[out.length - 1] += ' ' + s
    else out.push(s)
  }
  return out
}

/** The pieces of a cleaned reply, in order and with every word of it; [] for nothing to say. */
function splitReply(source) {
  const paragraphs = []
  for (const line of String(source).split('\n')) {
    const p = line.trim()
    if (!p) continue
    if (paragraphs.length && /^\p{Ll}/u.test(p)) paragraphs[paragraphs.length - 1] += '\n' + p
    else paragraphs.push(p)
  }
  const units = paragraphs.flatMap((p) => (p.length > PIECE_MAX && !p.includes('\n') ? sentenceGroups(p, PIECE_MAX) : [p]))
  if (!units.length) return []
  let first = units[0]
  let i = 1
  if (first.length < FIRST_MIN) {
    while (i < units.length && first.length + 1 + units[i].length <= FIRST_MAX) first += '\n' + units[i++]
  }
  const pieces = [first]
  let cur = ''
  for (; i < units.length; i++) {
    if (cur && cur.length + 1 + units[i].length > PIECE_MAX) {
      pieces.push(cur)
      cur = ''
    }
    cur = cur ? cur + '\n' + units[i] : units[i]
  }
  if (cur) pieces.push(cur)
  return pieces
}

/** What piece i's run translates: { text }. */
function pieceInput(pieces, i) {
  return { text: pieces[i] }
}

module.exports = { splitReply, pieceInput, FIRST_MIN, FIRST_MAX, PIECE_MAX }
