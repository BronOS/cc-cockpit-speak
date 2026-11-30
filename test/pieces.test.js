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
const { cyr } = require('./fixtures/cyr')

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude')
const T = { timeout: 15000 }
// The mechanics on a Latin-script target (no reminder, no rewrite); the rewrite cases below pick Russian.
const PICK = { to: 'es', model: 'haiku', effort: 'default' }
const RU = { to: 'ru', model: 'haiku', effort: 'default' }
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

test('the split: a line starting with a lowercase letter goes with the line before it, never starts a piece', () => {
  const lead = para(0, 200)
  const list = ['Three things changed:', 'the parser keeps its place;', 'the voice waits;', 'и ещё одно.']
  const p = splitReply([lead, para(1, 380), ...list, para(2, 300)].join('\n'))
  assert.equal(p[0], lead)
  assert.ok(p.some((x) => x.includes(list.join('\n'))), p.join(' | '))
  assert.ok(p.every((x) => !/^\p{Ll}/u.test(x)))
  // A long lead-in with its items is not cut at its sentences.
  const long = para(5, 450) + '\n' + 'then more words follow here. '.repeat(4).trim()
  assert.ok(splitReply(lead + '\n' + long).includes(long))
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
    assert.match(r.reason, /^piece 3 of 4: failed twice: claude exited with code 1/)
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
    assert.ok(got.at(-1).endsWith('El resto está en la pantalla.'))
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
    assert.match(r.reason, /^piece 3 of 4: failed twice: no new text for 0\.4 s/)
    assert.deepEqual(order(got), [0, 1])
    assert.equal(s.runs().filter((x) => x.argv).length, 5, 'the hanging piece ran twice')
  } finally {
    s.done()
  }
})

// ---- a voice that reads only its own script: the reminder and the fix step ----

const LATIN = /[A-Za-z0-9]/
const stdins = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
/** A fix step for the tests: records what it got, answers each kept text with its Latin turned Cyrillic. */
function fixer(how = 'ok') {
  const calls = []
  const fix = async (text, o) => {
    calls.push({ text, signal: o.signal })
    if (how === 'throw') throw new Error('broke')
    if (how === 'fail') return { ok: false, reason: 'no' }
    if (how === 'empty') return { ok: true, text: ' ' }
    if (how === 'hang') return new Promise((r) => o.signal.addEventListener('abort', () => r({ ok: false, reason: 'cancelled' })))
    await sleep(50)
    return { ok: true, text: cyr(text.replace(/\{|\}/g, '')).replace(/[0-9]/g, 'цифра'), usage: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0 } }
  }
  return { fix, calls }
}

test('Russian: the reminder follows the fence on stdin; a Latin-script target gets none', T, async () => {
  const file = path.join(os.tmpdir(), 'speak-stdin-' + process.pid + '-' + Date.now())
  const s = setup({ FAKE_CLAUDE_STDIN: file })
  try {
    await s.run('Alpha one.', RU).job.done
    await s.run('Alpha one.', PICK).job.done
    const [ru, es] = stdins(file)
    assert.match(ru, /^<text>\nAlpha one\.\n<\/text>\n\nTranslate the text above into Russian, all of it\. Your answer must contain no Latin letter and no digit at all: /)
    assert.equal(es, '<text>\nAlpha one.\n</text>')
  } finally {
    s.done()
    fs.rmSync(file, { force: true })
  }
})

test('Russian with a fix step: a sentence with Latin left is kept back, fixed once the piece ended, then handed over', T, async () => {
  const s = setup()
  const f = fixer()
  try {
    const { got, job } = s.run('Alpha one. Beta {Mac} two. Gamma three.', { ...RU, fix: f.fix })
    const r = await job.done
    assert.equal(r.ok, true, r.reason)
    assert.deepEqual(got, ['РУ(Алпха оне.', 'Бета Мац тво. Гамма тхрее.)'])
    assert.deepEqual(f.calls.map((c) => c.text), ['Бета Mac тво. Гамма тхрее.)'])
    assert.deepEqual([r.fixes, r.unfixed], [1, 0])
    assert.equal(r.usage.input, 2 + 1)
  } finally {
    s.done()
  }
})

test('Russian with a fix step: a digit is kept back too; only the piece with one is fixed, all in source order', T, async () => {
  const s = setup()
  const f = fixer()
  try {
    const src = [para(0, 200).replace(/[0-9]/g, ''), 'Para one starts. Run 2 tests now.', 'Para three starts.'].join('\n')
    const { got, job } = s.run(src, { ...RU, fix: f.fix })
    assert.equal(job.pieces, 2)
    const r = await job.done
    assert.equal(r.ok, true, r.reason)
    assert.equal(f.calls.length, 1)
    assert.ok(!got.some((t) => LATIN.test(t)), got.join(' | '))
    const all = got.join(' ')
    assert.ok(all.indexOf('Пара  стартс.') < all.indexOf('Рун цифра') && all.indexOf('Рун цифра') < all.indexOf('Пара тхрее стартс.'), all)
  } finally {
    s.done()
  }
})

for (const how of ['fail', 'throw', 'empty']) {
  test(`a fix step that ${how === 'empty' ? 'answers nothing' : how + 's'} hands over the kept text unfixed`, T, async () => {
    const s = setup()
    const f = fixer(how)
    try {
      const { got, job } = s.run('Alpha one. Beta {Mac} two.', { ...RU, fix: f.fix })
      const r = await job.done
      assert.equal(r.ok, true, r.reason)
      assert.deepEqual(got, ['РУ(Алпха оне.', 'Бета Mac тво.)'])
      assert.deepEqual([r.fixes, r.unfixed], [1, 1])
    } finally {
      s.done()
    }
  })
}

test('a Latin-script target never runs the fix step', T, async () => {
  const s = setup()
  const f = fixer()
  try {
    const { got, job } = s.run('Alpha one. Beta {Mac} 2 two.', { ...PICK, fix: f.fix })
    const r = await job.done
    assert.equal(r.ok, true)
    assert.deepEqual([r.fixes, f.calls.length], [0, 0])
    assert.deepEqual(got, ['RU(Alpha one.', 'Beta {Mac} 2 two.)'])
  } finally {
    s.done()
  }
})

test('without a fix step every sentence goes over as it comes, Latin or not', T, async () => {
  const s = setup()
  try {
    const { got, job } = s.run('Alpha one. Beta {Mac} two.', RU)
    const r = await job.done
    assert.deepEqual([r.ok, r.fixes], [true, 0])
    assert.deepEqual(got, ['РУ(Алпха оне.', 'Бета Mac тво.)'])
  } finally {
    s.done()
  }
})

test('a stop while the fix step runs aborts it, and nothing more is handed over', T, async () => {
  const s = setup()
  const f = fixer('hang')
  try {
    const ac = new AbortController()
    const { got, job } = s.run('Alpha one. Beta {Mac} two.', { ...RU, fix: f.fix, signal: ac.signal })
    while (!f.calls.length) await sleep(10)
    assert.equal(f.calls[0].signal.aborted, false)
    ac.abort()
    const r = await job.done
    assert.deepEqual([r.ok, r.reason], [false, 'cancelled'])
    assert.equal(f.calls[0].signal.aborted, true)
    await sleep(100)
    assert.deepEqual(got, ['РУ(Алпха оне.'])
  } finally {
    s.done()
  }
})
