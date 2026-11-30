'use strict'
// A reply's translation in pieces (lib/split.js cuts them and says what each piece's run gets): every piece runs as
// its own streamed claude run, in parallel within the translator's slots, and the voice hears them in source order.
// The piece at the head of the line hands its sentences over as they arrive; a later piece keeps its sentences until
// every piece before it was handed over whole, then hands them over at once.
//
//   const job = translateReply(translator, source, { to, model, effort, signal, onText, fix })
//   job.pieces                // how many
//   job.starved(true | false) // the voice said everything handed over and waits (the worker says so), or no longer
//   await job.done            // { ok, reason?, said, pieces, firstMs, fixes, unfixed, usage, capped? }
//
// The fix step (the seam for what a voice that reads only its own script cannot read): with fix given and a target
// whose voice reads no Latin letter or digit (languages.js ownScript), a piece hands its sentences over until the
// first one with such a character, keeps that one and every one after it, and once the piece ended calls
//   fix(kept, { to, model, effort, signal }) -> Promise<{ ok: true, text, usage? } | { ok: false, reason, usage? }>
// and hands over its text, or the kept text unfixed when it fails (the voice drops what it cannot read, as before).
// fix runs its own claude call, if any, through the translator (its slots, the reply's signal); it must never
// change more than the words it was for. The host passes the word map (translate.js fixWords) for Russian. Without
// fix, every sentence goes over as it comes.
//
// The clocks (each says what it measures):
//  - The first speech: firstSentenceMs (the translator's 30 s) from the reply's start to the first text handed over,
//    else the English original is said, as before. It counts everything the listener waits through: the --help check,
//    the waits for a slot (four per window, shared with other replies, maps and announcements), the head's thinking,
//    and a first sentence kept back for the fix step with the fix call after it (only a hand-over stops it).
//  - A piece's own (lib/translate.js): every piece fails after IDLE_MS with no new text, from its own start, never
//    the reply's: the rest of a long reply, thinking for up to half a minute while the voice still reads the head, is
//    not cut for it.
//  - The reply's stall: STARVED_MS, counted only while the voice is starved (the worker reports it: it has played
//    everything handed over and waits) and the head-of-line piece hands over nothing. Past it the reply ends there:
//    nothing more of it is said. A slow piece while the voice is busy never starts it. Sized for the worst wait the
//    voice can have with nothing wrong: a head of a few words ("Done.") before a rest of 2,000 characters or more,
//    whose thinking took 17-29 s, and then the word map (MAP_MS, 15 s) when its first sentence holds a Latin word.
//  - The worker's own end of an open item (worker/speak_worker.py STREAM_IDLE) is for a dead host only: it counts
//    while the voice is starved, and is longer than this stall.
//
// Failures: the first piece failing before any sentence (or giving none in time) fails the reply with nothing said,
// and the host says the English original. A later piece that fails is run once more, ahead of every waiting run (the
// voice will soon need it); failing again, the reply ends there once the voice reached it (the pieces before it are
// still said), with the reason. A piece that fails after some of its sentences were handed over cannot be run again
// (they would be said twice): the reply ends there. The 3x cap counts from at least CAP_FLOOR characters (a head of a
// few words, "Fixed in 0.30.1.", says its version in words and would pass 3x itself); a capped piece with more after
// it is cut at a sentence and the next piece follows, and only the last piece ends with "the rest is on screen". Abort (signal) kills every running piece and fix call and starts none of the queued ones.

const { splitReply, pieceInput } = require('./split')
const { unreadableIn, TIMEOUT_MS, MAX_GROWTH, REST, capLength } = require('./translate')

const STARVED_MS = 60 * 1000
const CAP_FLOOR = 300
const RETRIES = 1

const seconds = (ms) => String(Math.round(ms / 100) / 10)

/**
 * confirmSpeech: the first-speech clock runs until the caller's job.spoken() (its say is made: a check it awaits
 * between the hand-over and the say counts too), not only to the first hand-over.
 * gate: async () => whether the reply is still wanted, read before each claude spawn (the host's shared stop stamp).
 * firstSentenceMs: the bound from the start to the first text handed over (the translator's own, 30 s, when left out). split:
 * the cut (lib/split.js's; the tests give their own to run many pieces, which this file handles as well as two).
 */
function translateReply(translator, source, { to, model, effort, signal, onText, fix, gate, firstSentenceMs, confirmSpeech = false, starvedMs = STARVED_MS, split = splitReply } = {}) {
  const texts = split(source)
  const n = texts.length
  const ctl = new AbortController()
  // held: the sentences from the first one the voice cannot read on, kept for the fix step. failed: why the piece
  // gave up for good; the reply ends there once the voice reaches it (the pieces before it are still said).
  // out: characters of the current run's sentences taken for the voice (the fix step's text counts against the same cap).
  const pieces = texts.map(() => ({ buf: [], held: [], out: 0, done: false, capped: false, failed: null, run: 0, tries: 0, handedAny: false }))
  const capOf = (i) => MAX_GROWTH * Math.max(pieceInput(texts, i).text.length, CAP_FLOOR)
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }
  const addUsage = (u) => u && Object.keys(usage).forEach((k) => (usage[k] += u[k] || 0))
  const unreadable = typeof fix === 'function' ? unreadableIn(to) : null
  const t0 = Date.now()
  let firstMs = null // to the first text handed over (the first sound, give or take the voice's own start)
  let fixes = 0
  let unfixed = 0 // fix calls that failed: their text was said as it was
  let head = 0
  let handed = 0
  let finished = false
  let starvedTimer = null
  let firstTimer = null
  let spoken = false // the first text reached the voice: the first hand-over, or the caller's spoken() with confirmSpeech
  let resolveDone
  const done = new Promise((r) => (resolveDone = r))

  function finish(r) {
    if (finished) return
    finished = true
    clearTimeout(starvedTimer)
    ctl.abort() // the runs still going are killed; queued ones never start
    const out = { ...r, said: handed > 0, pieces: n, firstMs, fixes, unfixed, usage }
    // All handed over but not yet spoken (the caller's check before its say is still going): the result waits for
    // spoken(), or the first-speech clock fails it, as it would have the translation; an abort still cancels it.
    if (out.ok && confirmSpeech && !spoken && firstTimer) {
      held = out
      return
    }
    if (signal) signal.removeEventListener('abort', onAbort)
    clearTimeout(firstTimer)
    resolveDone(out)
  }
  const onAbort = () => {
    if (held) return settleHeld({ ...held, ok: false, reason: 'cancelled' })
    finish({ ok: false, reason: 'cancelled' })
  }
  let held = null // finish's ok result while it waits for spoken()
  function settleHeld(r) {
    held = null
    clearTimeout(firstTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
    resolveDone(r)
  }
  // The caller's gate, read before each spawn (the --help check, every piece and retry, the fix step's call): no
  // longer wanted ends the reply as cancelled, as an abort would.
  const gated =
    typeof gate === 'function'
      ? async () => {
          let ok = true
          try {
            ok = (await gate()) !== false
          } catch {
            ok = true // as the translator's own read: the stop still reaches the voice through the worker
          }
          if (!ok) onAbort()
          return ok && !finished
        }
      : undefined

  function hand(text) {
    if (firstMs === null) firstMs = Date.now() - t0
    handed++
    if (!confirmSpeech) heard()
    clearTimeout(starvedTimer) // the voice has text again; the worker says when it is starved anew
    starvedTimer = null
    try {
      if (typeof onText === 'function') onText(text)
    } catch {
      // the caller's listener
    }
  }

  /** Hands over what the head of the line has, and moves the line on past every piece handed over whole. */
  function flush() {
    while (!finished && head < n) {
      const p = pieces[head]
      while (p.buf.length) {
        p.handedAny = true
        hand(p.buf.shift())
      }
      if (p.failed) return finish({ ok: false, reason: p.failed })
      if (!p.done) return
      if (p.capped && head === n - 1) return finish({ ok: true, capped: true }) // its "rest is on screen" ends the reply
      head++
    }
    if (!finished && head >= n) finish({ ok: true })
  }

  function runPiece(i, front) {
    const p = pieces[i]
    const run = ++p.run
    p.buf = []
    p.held = []
    p.out = 0
    const input = pieceInput(texts, i)
    const take = (t) => {
      p.out += (p.out ? 1 : 0) + t.length
      p.buf.push(t)
    }
    translator
      .translateStream(input.text, {
        to,
        model,
        effort,
        signal: ctl.signal,
        checked: true,
        front,
        firstSentenceMs: 0, // the reply's own clock below: a run's would stop at a sentence the fix step keeps
        capBase: capOf(i) / MAX_GROWTH,
        gate: gated,
        ...(i < n - 1 ? { rest: '' } : {}),
        onText: (t) => {
          if (finished || p.run !== run) return
          if (!unreadable || (!p.held.length && !unreadable.test(t))) take(t)
          else {
            // The worker's own sentence ends: whatever it cuts, these are whole sentences of the same text.
            for (const sentence of t.split(/(?<=[.!?।])\s+/)) {
              if (!p.held.length && !unreadable.test(sentence)) take(sentence)
              else p.held.push(sentence)
            }
          }
          if (i === head) flush()
        },
      })
      .then((r) => ended(i, run, r))
  }

  function ended(i, run, r) {
    const p = pieces[i]
    addUsage(r.usage)
    if (finished || p.run !== run) return
    if (r.ok) {
      p.capped = r.capped === true
      if (p.held.length) return fixHeld(i, run)
      p.done = true
      return flush()
    }
    if (r.reason === 'cancelled') return // only ever our own abort, which finished the reply already
    if (i === 0 && handed === 0) return finish({ ok: false, reason: r.reason })
    // Which piece, for a reply of several (a one-piece reply reads as before).
    const where = n > 1 ? `piece ${i + 1} of ${n}: ` : ''
    if (p.handedAny) return finish({ ok: false, reason: `${where}${r.reason}` })
    if (p.tries < RETRIES) {
      p.tries++
      return runPiece(i, true)
    }
    // What the failed run gave while it waited its turn is dropped: the reply ends where this piece starts, and
    // half a piece said before "stopped reading there" would leave the listener guessing where it broke off.
    p.buf = []
    p.held = []
    p.failed = `${where}failed twice: ${r.reason}`
    flush()
  }

  /** The piece's kept sentences through the fix step, then handed over with the piece (unfixed when it fails). */
  function fixHeld(i, run) {
    const p = pieces[i]
    const kept = p.held.join(' ')
    p.held = []
    fixes++
    const settle = (r) => {
      addUsage(r && r.usage)
      if (finished || p.run !== run) return
      const ok = r && r.ok === true && typeof r.text === 'string' && r.text.trim()
      if (!ok) unfixed++
      // The spoken forms are longer than the words they replace ("64": "шестьдесят четыре"): the piece's 3x cap holds
      // after them too, cut at a sentence as the run's own cut, the last piece's ending with "the rest is on screen".
      let text = ok ? r.text.trim() : kept
      const room = capOf(i) - p.out - (p.out ? 1 : 0)
      if (text.length > room) {
        // Exactly within the cap, the notice included: with less room left than the notice needs (the piece's own
        // sentences took nearly all of it), nothing more is said, the notice neither.
        const tail = i === n - 1 ? REST[to] : ''
        text = room >= tail.length ? capLength(text, room, tail, { words: p.out === 0 }) : ''
        p.capped = true
      }
      if (text) p.buf.push(text)
      p.done = true
      flush()
    }
    Promise.resolve()
      .then(() => fix(kept, { to, model, effort, signal: ctl.signal, gate: gated }))
      .then(settle, () => settle(null))
  }

  /** The first speech is made: the first-speech clock stops (and a result held for it goes out). */
  function heard() {
    spoken = true
    clearTimeout(firstTimer)
    if (held) settleHeld(held)
  }

  function starved(on) {
    if (finished) return
    if (!on) {
      clearTimeout(starvedTimer)
      starvedTimer = null
      return
    }
    if (starvedTimer) return
    starvedTimer = setTimeout(() => finish({ ok: false, reason: `the translation stalled: the voice waited ${seconds(starvedMs)} s for the next text` }), starvedMs)
  }

  ;(async () => {
    if (!n) return finish({ ok: false, reason: 'nothing to translate' })
    const firstBound = [firstSentenceMs, translator.firstSentenceMs, TIMEOUT_MS].find((v) => Number.isFinite(v) && v > 0)
    firstTimer = setTimeout(() => {
      if (spoken) return
      const why = 'no translated sentence within ' + seconds(firstBound) + ' s'
      if (held) settleHeld({ ...held, ok: false, reason: why })
      else finish({ ok: false, reason: why })
    }, firstBound)
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }
    // One --help check for the reply, not one per piece: each is a process and about 0.3 s.
    const refused = await translator.checkStream({ effort, signal: ctl.signal, gate: gated })
    if (finished) return
    if (refused) return finish({ ok: false, reason: refused })
    for (let i = 0; i < n; i++) runPiece(i, false)
  })().catch((e) => finish({ ok: false, reason: String((e && e.message) || e).slice(0, 200) }))

  return { pieces: n, starved, spoken: () => (!finished || held) && heard(), done }
}

module.exports = { translateReply, STARVED_MS, RETRIES }
