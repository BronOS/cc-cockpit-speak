'use strict'
// A reply's translation in pieces (lib/split.js cuts them): every piece runs as its own streamed claude run, in
// parallel within the translator's slots, and the voice hears them in source order. The piece at the head of the
// line hands its sentences over as they arrive; a later piece keeps its sentences until every piece before it was
// handed over whole, then hands them over at once.
//
//   const job = translateReply(translator, source, { to, model, effort, signal, onText })
//   job.pieces                // how many
//   job.starved(true | false) // the voice said everything handed over and waits (the worker says so), or no longer
//   await job.done            // { ok, reason?, said, pieces, usage, capped? }
//
// The clocks (each says what it measures):
//  - A piece's own (lib/translate.js): from its own start, never the reply's: the first piece has FIRST_MS to its
//    first sentence (else the English original is said, as before); every piece fails after IDLE_MS with no new text.
//    A later piece that thinks for 20 s while the voice still has a minute of text queued is not cut for it.
//  - The reply's stall: STARVED_MS, counted only while the voice is starved (the worker reports it: it has played
//    everything handed over) and the head-of-line piece hands over nothing. Past it the reply ends there: nothing
//    more of it is said. A slow piece while the voice is busy never starts it.
//  - The worker's own end of an open item (worker/speak_worker.py STREAM_IDLE) is for a dead host only: starved
//    with no append for longer than this stall.
//
// Failures: the first piece failing before any sentence (or giving none within FIRST_MS) fails the reply with nothing
// said, and the host says the English original. A later piece that fails is run once more (ahead of every waiting
// run); failing again, the reply ends where the voice is, with the reason. A piece that fails after some of its
// sentences were handed over cannot be run again (they would be said twice): the reply ends there. A piece cut by the
// 3x cap ends with "the rest is on screen", and the reply ends after it. Abort (signal) kills every running piece and
// starts none of the queued ones.

const { splitReply } = require('./split')
const { TIMEOUT_MS } = require('./translate')

const FIRST_MS = TIMEOUT_MS // 30 s
const STARVED_MS = 20 * 1000
const RETRIES = 1

const seconds = (ms) => String(Math.round(ms / 100) / 10)

/** firstMs: the first piece's bound to its first sentence (the translator's own, 30 s, when left out). */
function translateReply(translator, source, { to, model, effort, signal, onText, firstMs, starvedMs = STARVED_MS } = {}) {
  const texts = splitReply(source)
  const n = texts.length
  const ctl = new AbortController()
  // failed: why the piece gave up for good; the reply ends there once the voice reaches it (the pieces before it
  // are still said).
  const pieces = texts.map(() => ({ buf: [], done: false, capped: false, failed: null, run: 0, tries: 0, handedAny: false }))
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let head = 0
  let handed = 0
  let finished = false
  let starvedTimer = null
  let resolveDone
  const done = new Promise((r) => (resolveDone = r))

  function finish(r) {
    if (finished) return
    finished = true
    clearTimeout(starvedTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
    ctl.abort() // the runs still going are killed; queued ones never start
    resolveDone({ ...r, said: handed > 0, pieces: n, usage })
  }
  const onAbort = () => finish({ ok: false, reason: 'cancelled' })

  function hand(text) {
    handed++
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
      if (p.capped) return finish({ ok: true, capped: true }) // its "rest is on screen" ends the reply
      head++
    }
    if (!finished && head >= n) finish({ ok: true })
  }

  function runPiece(i, front) {
    const p = pieces[i]
    const run = ++p.run
    p.buf = []
    translator
      .translateStream(texts[i], {
        to,
        model,
        effort,
        signal: ctl.signal,
        checked: true,
        front,
        firstSentenceMs: i === 0 ? firstMs : 0,
        onText: (t) => {
          if (finished || p.run !== run) return
          p.buf.push(t)
          if (i === head) flush()
        },
      })
      .then((r) => ended(i, run, r))
  }

  function ended(i, run, r) {
    const p = pieces[i]
    if (r.usage) for (const k of Object.keys(usage)) usage[k] += r.usage[k] || 0
    if (finished || p.run !== run) return
    if (r.ok) {
      p.done = true
      p.capped = r.capped === true
      return flush()
    }
    if (r.reason === 'cancelled') return // only ever our own abort, which finished the reply already
    if (i === 0 && handed === 0) return finish({ ok: false, reason: r.reason })
    const where = `piece ${i + 1} of ${n}`
    if (p.handedAny) return finish({ ok: false, reason: `${where}: ${r.reason}` })
    if (p.tries < RETRIES) {
      p.tries++
      return runPiece(i, true)
    }
    p.failed = `${where} failed twice: ${r.reason}`
    flush()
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
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }
    // One --help check for the reply, not one per piece: each is a process and about 0.3 s.
    const refused = await translator.checkStream({ effort, signal: ctl.signal })
    if (finished) return
    if (refused) return finish({ ok: false, reason: refused })
    for (let i = 0; i < n; i++) runPiece(i, false)
  })().catch((e) => finish({ ok: false, reason: String((e && e.message) || e).slice(0, 200) }))

  return { pieces: n, starved, done }
}

module.exports = { translateReply, FIRST_MS, STARVED_MS, RETRIES }
