'use strict'
// A reply translated in pieces: the split, the order the voice hears them in, retries, the clocks, the slots.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { splitReply, FIRST_MIN, FIRST_MAX, PIECE_MAX } = require('../lib/split')
const { translateReply } = require('../lib/pieces')
const { createTranslator } = require('../lib/translate')
const { processes } = require('./helpers/processes')

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude')
const T = { timeout: 15000 }
const PICK = { to: 'ru', model: 'haiku', effort: 'default' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A paragraph of about len characters, its first sentence naming it ("Para 3 starts."). */
const para = (i, len = 300) => {
  let t = `Para ${i} starts.`
  for (let k = 0; t.length < len - 30; k++) t += ` Filler ${i}.${k} goes on.`
  return t
}
const reply = (n) => Array.from({ length: n }, (_, i) => para(i)).join('\n')

function setup(env = {}, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speak-pc-'))
  const p = processes({ FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_DELTA_MS: '1', FAKE_CLAUDE_CHUNK: '20', ...env })
  const spawned = []
  const spawn = (argv, o) => {
    const c = p.spawn(argv, o)
    spawned.push({ argv, pid: c.pid })
    return c
  }
  const tr = createTranslator({ spawn, cwd: dir, bin: FAKE, ...opts })
  const run = (source, o = {}) => {
    const got = []
    const job = translateReply(tr, source, { ...PICK, onText: (t) => got.push(t), ...o })
    return { got, job }
  }
  const runs = () => spawned.filter((s) => s.argv.includes('-p'))
  const helps = () => spawned.filter((s) => s.argv[1] === '--help')
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  return { tr, run, runs, helps, alive, dir, done: () => (p.killAll(), fs.rmSync(dir, { recursive: true, force: true })) }
}
/** The paragraphs the handed-over text names, in the order the voice gets them. */
const order = (got) => [...got.join(' ').matchAll(/Para (\d+) starts\./g)].map((m) => Number(m[1]))

// ---- the split ----

test('the split: the first paragraph alone, short ones joined up to 300, then groups of up to 500', () => {
  assert.deepEqual(splitReply(''), [])
  assert.deepEqual(splitReply('One line.'), ['One line.'])
  const long = para(0, 200)
  assert.deepEqual(splitReply([long, para(1, 200), para(2, 200)].join('\n')), [long, para(1, 200) + '\n' + para(2, 200)])
  // A first paragraph under 150: the next ones join it while it stays within 300.
  const s = splitReply(['Hi.', 'Done.', para(1, 200), para(2, 200)].join('\n'))
  assert.equal(s[0], 'Hi.\nDone.\n' + para(1, 200))
  assert.ok(s[0].length <= FIRST_MAX)
  assert.equal(s[1], para(2, 200))
  // Later pieces stay within 500; a paragraph over it is cut at sentence ends; nothing is lost.
  const big = para(9, 1400)
  const p = splitReply([para(0, 200), big, para(1, 100)].join('\n'))
  assert.ok(p.slice(1).every((x) => x.length <= PIECE_MAX), p.map((x) => x.length).join(','))
  assert.ok(p.length >= 4)
  assert.equal(p.join(' ').replace(/\s+/g, ' '), [para(0, 200), big, para(1, 100)].join(' '))
  assert.ok(p.slice(1, -1).every((x) => /[.!?]$/.test(x)), 'cut at sentence ends')
  assert.ok(FIRST_MIN < FIRST_MAX && FIRST_MAX < PIECE_MAX)
  // A sentence longer than a piece is cut at a space, never mid-word.
  const words = ('word '.repeat(150) + 'end.').trim()
  const w = splitReply(para(0, 200) + '\n' + words)
  assert.ok(w.slice(1).every((x) => x.length <= PIECE_MAX && x.split(/\s+/).every((y) => y === 'word' || y === 'end.')))
})

// ---- the order, the slots, one help check ----

test('pieces run in parallel but are handed over in source order; one --help check per reply', T, async () => {
  const s = setup({ FAKE_CLAUDE_SLOW_ON: 'Para 1 starts', FAKE_CLAUDE_SLOW_MS: '700' })
  try {
    const { got, job } = s.run(reply(5))
    assert.equal(job.pieces, 5)
    const r = await job.done
    assert.equal(r.ok, true, r.reason)
    assert.deepEqual(order(got), [0, 1, 2, 3, 4])
    assert.equal(s.helps().length, 1)
    assert.equal(s.runs().length, 5)
    assert.ok(r.usage.output > 0 && r.usage.cacheRead === 500, JSON.stringify(r.usage))
    // The texts are whole: every piece's "RU(...)" opened and closed, in order.
    assert.equal(got.join(' ').match(/RU\(/g).length, 5)
  } finally {
    s.done()
  }
})

test('a one-piece reply streams as before', T, async () => {
  const s = setup()
  try {
    const { got, job } = s.run('One is here. Two is there.')
    assert.equal(job.pieces, 1)
    assert.equal((await job.done).ok, true)
    assert.deepEqual(got, ['RU(One is here.', 'Two is there.)'])
  } finally {
    s.done()
  }
})

test('at most four live runs across replies; the second reply waits behind the first', T, async () => {
  const s = setup({ FAKE_CLAUDE_SLOW_ON: 'Para', FAKE_CLAUDE_SLOW_MS: '300' })
  try {
    const a = s.run(reply(6))
    const b = s.run(reply(3))
    let most = 0
    const t = setInterval(() => (most = Math.max(most, s.runs().filter((x) => s.alive(x.pid)).length)), 20)
    const [ra, rb] = await Promise.all([a.job.done, b.job.done])
    clearInterval(t)
    assert.ok(ra.ok && rb.ok)
    assert.ok(most <= 4 && most >= 3, 'live runs at most: ' + most)
    assert.deepEqual(order(a.got), [0, 1, 2, 3, 4, 5])
    assert.deepEqual(order(b.got), [0, 1, 2])
  } finally {
    s.done()
  }
})

test('an abort kills every running piece and starts none of the queued ones', T, async () => {
  const s = setup({ FAKE_CLAUDE_HANG_ON: 'Para' })
  try {
    const ac = new AbortController()
    const { job } = s.run(reply(8), { signal: ac.signal })
    while (s.runs().length < 4) await sleep(10)
    await sleep(100)
    assert.equal(s.runs().length, 4, 'four live, four queued')
    const t0 = Date.now()
    ac.abort()
    const r = await job.done
    assert.deepEqual([r.ok, r.reason, r.said], [false, 'cancelled', false])
    assert.ok(Date.now() - t0 < 1000)
    await sleep(300)
    assert.equal(s.runs().length, 4, 'none of the queued pieces started')
    assert.ok(s.runs().every((x) => !s.alive(x.pid)), 'every running piece was killed')
    assert.deepEqual(s.tr.slots(), { live: 0, queued: 0 })
  } finally {
    s.done()
  }
})

// ---- failures ----

test('the first piece failing before any sentence fails the reply with nothing said (the host says English)', T, async () => {
  const s = setup({ FAKE_CLAUDE_FAIL_ON: 'Para 0 starts' })
  try {
    const { got, job } = s.run(reply(4))
    const r = await job.done
    assert.deepEqual([r.ok, r.said], [false, false])
    assert.match(r.reason, /code 1: Error: this piece broke/)
    assert.deepEqual(got, [])
  } finally {
    s.done()
  }
})

test('a later piece that fails is run once more and the reply goes on in order', T, async () => {
  const s = setup({ FAKE_CLAUDE_FAIL_ON: 'Para 2 starts', FAKE_CLAUDE_FAIL_ONCE: path.join(os.tmpdir(), 'speak-once-' + process.pid + '-' + Date.now()) })
  try {
    const { got, job } = s.run(reply(4))
    const r = await job.done
    assert.equal(r.ok, true, r.reason)
    assert.deepEqual(order(got), [0, 1, 2, 3])
    assert.equal(s.runs().length, 5)
  } finally {
    s.done()
  }
})

test('a later piece that fails twice ends the reply there, after the pieces before it', T, async () => {
  const s = setup({ FAKE_CLAUDE_FAIL_ON: 'Para 2 starts', FAKE_CLAUDE_SLOW_ON: 'Para 0 starts', FAKE_CLAUDE_SLOW_MS: '300' })
  try {
    const { got, job } = s.run(reply(4))
    const r = await job.done
    assert.deepEqual([r.ok, r.said], [false, true])
    assert.match(r.reason, /^piece 3 of 4 failed twice: claude exited with code 1/)
    assert.deepEqual(order(got), [0, 1])
  } finally {
    s.done()
  }
})

test('the 3x cap applies per piece, and a capped piece ends the reply with the rest-on-screen sentence', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'long', FAKE_CLAUDE_CHUNK: '60' })
  try {
    const { got, job } = s.run(reply(3))
    const r = await job.done
    assert.equal(r.ok, true)
    assert.equal(r.capped, true)
    assert.ok(got.at(-1).endsWith('Остальное на экране.'))
    assert.deepEqual(order(got), [0])
    assert.ok(got.join(' ').length <= 3 * para(0).length)
  } finally {
    s.done()
  }
})

// ---- the clocks ----

test('a slow piece while the voice is still busy: not cut', T, async () => {
  const s = setup({ FAKE_CLAUDE_SLOW_ON: 'Para 1 starts', FAKE_CLAUDE_SLOW_MS: '1200' }, { idleMs: 3000 })
  try {
    // The stall is 0.3 s here, but the voice never says it is starved: the slow piece is waited for.
    const { got, job } = s.run(reply(3), { starvedMs: 300 })
    const r = await job.done
    assert.equal(r.ok, true, r.reason)
    assert.deepEqual(order(got), [0, 1, 2])
  } finally {
    s.done()
  }
})

test('the voice starved while the head piece gives nothing: the reply ends there after the stall bound', T, async () => {
  const s = setup({ FAKE_CLAUDE_SLOW_ON: 'Para 1 starts', FAKE_CLAUDE_SLOW_MS: '5000' })
  try {
    const { got, job } = s.run(reply(3), { starvedMs: 300 })
    while (!got.length) await sleep(10)
    await sleep(100)
    job.starved(true)
    const t0 = Date.now()
    const r = await job.done
    assert.ok(Date.now() - t0 >= 250)
    assert.deepEqual([r.ok, r.said], [false, true])
    assert.match(r.reason, /the voice waited 0\.3 s for the next text/)
    assert.deepEqual(order(got), [0])
  } finally {
    s.done()
  }
})

test('starved, then text again: the stall clock stops', T, async () => {
  const s = setup({ FAKE_CLAUDE_SLOW_ON: 'Para 1 starts', FAKE_CLAUDE_SLOW_MS: '400' })
  try {
    const { got, job } = s.run(reply(3), { starvedMs: 600 })
    while (!got.length) await sleep(10)
    job.starved(true) // the slow piece hands over within the bound: the clock stops
    const r = await job.done
    assert.equal(r.ok, true, r.reason)
    assert.deepEqual(order(got), [0, 1, 2])
  } finally {
    s.done()
  }
})

test('a piece with no text for its idle bound fails, from its own start (and is retried)', T, async () => {
  const s = setup({ FAKE_CLAUDE_HANG_ON: 'Para 2 starts' }, { idleMs: 400 })
  try {
    const { got, job } = s.run(reply(4))
    const r = await job.done
    assert.equal(r.ok, false)
    assert.match(r.reason, /^piece 3 of 4 failed twice: no new text for 0\.4 s/)
    assert.deepEqual(order(got), [0, 1])
    assert.equal(s.runs().filter((x) => x.argv).length, 5, 'the hanging piece ran twice')
  } finally {
    s.done()
  }
})
