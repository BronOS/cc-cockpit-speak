'use strict'
// A reply translated in pieces: the split, the order the voice hears them in, retries, the clocks, the slots.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { splitReply, SHORT_MAX, HEAD_MIN, HEAD_MAX, HEAD_CUT } = require('../lib/split')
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
    const job = translateReply(tr, source, { ...PICK, onText: (t) => got.push(t), split: byLine, ...o })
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
/** A cut of one piece per line: the order, retry and clock tests run many pieces (the real cut makes two at most). */
const byLine = (src) => String(src).split('\n').filter((l) => l.trim())
/** The paragraphs the handed-over text names, in the order the voice gets them. */
const order = (got) => [...got.join(' ').matchAll(/Para (\d+) starts\./g)].map((m) => Number(m[1]))

// ---- the split ----

test('the split: under 600 characters one piece; else a head of the first paragraphs to 300 (never past 700) and the rest', () => {
  assert.deepEqual(splitReply(''), [])
  assert.deepEqual(splitReply('One line.\nTwo lines.'), ['One line.\nTwo lines.'])
  const short = [para(0, 200), para(1, 200), para(2, 150)].join('\n')
  assert.ok(short.length < SHORT_MAX)
  assert.deepEqual(splitReply(short), [short])
  // The head takes paragraphs until it reaches 300.
  assert.deepEqual(splitReply([para(0, 200), para(1, 200), para(2, 300), para(3, 300)].join('\n')), [
    para(0, 200) + '\n' + para(1, 200),
    para(2, 300) + '\n' + para(3, 300),
  ])
  // ... never past 700 with a further paragraph.
  assert.deepEqual(splitReply([para(0, 200), para(1, 600), para(2, 300)].join('\n')), [para(0, 200), para(1, 600) + '\n' + para(2, 300)])
  // A first paragraph of 300 to 700 is the head alone; one paragraph only is one piece.
  assert.deepEqual(splitReply([para(0, 650), para(1, 300)].join('\n')), [para(0, 650), para(1, 300)])
  assert.deepEqual(splitReply(para(0, 680)), [para(0, 680)])
  assert.ok(HEAD_MIN < HEAD_CUT && HEAD_CUT < HEAD_MAX && HEAD_MAX > SHORT_MAX)
})

test('the split: a first paragraph over 700 is cut at its last sentence end at or under 500; the rest opens piece two', () => {
  const big = para(0, 1400)
  const [head, rest] = splitReply(big + '\n' + para(1, 300))
  assert.ok(head.length <= HEAD_CUT && head.length > HEAD_CUT - 40, String(head.length))
  assert.ok(/\.$/.test(head))
  assert.equal(head + ' ' + rest.split('\n')[0], big)
  assert.ok(rest.endsWith('\n' + para(1, 300)))
  // A first sentence longer than 500 is the head whole.
  const long = 'word '.repeat(150).trim() + '. ' + para(1, 300)
  assert.equal(splitReply(long)[0], 'word '.repeat(150).trim() + '.')
})

test('the split: a line starting with a lowercase letter goes with the line before it, never starts a piece', () => {
  const list = ['Three things changed:', 'the parser keeps its place;', 'the voice waits;', 'и ещё одно.']
  const p = splitReply([para(0, 200), ...list, para(2, 600)].join('\n'))
  assert.deepEqual(p, [para(0, 200) + '\n' + list.join('\n'), para(2, 600)])
  // The head may not stop inside a list: its items go with their lead-in.
  const q = splitReply([para(0, 320), 'and one more line;', 'then the last.', para(2, 400)].join('\n'))
  assert.deepEqual(q, [para(0, 320) + '\nand one more line;\nthen the last.', para(2, 400)])
  assert.ok([...p, ...q].every((x) => !/^\p{Ll}/u.test(x)))
})

test('the real cut runs as two pieces: the head streams first, the rest after it, one --help check', T, async () => {
  const s = setup({ FAKE_CLAUDE_SLOW_ON: 'Para 0 starts', FAKE_CLAUDE_SLOW_MS: '400' })
  try {
    const { got, job } = s.run(reply(5), { split: splitReply })
    assert.equal(job.pieces, 2)
    const r = await job.done
    assert.equal(r.ok, true, r.reason)
    assert.deepEqual(order(got), [0, 1, 2, 3, 4])
    assert.equal(s.helps().length, 1)
    assert.equal(s.runs().length, 2)
  } finally {
    s.done()
  }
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

test('a later piece that gave sentences and failed twice while waiting its turn: none of them is said', T, async () => {
  const s = setup({ FAKE_CLAUDE_FAILMID_ON: 'Para 1 starts', FAKE_CLAUDE_SLOW_ON: 'Para 0 starts', FAKE_CLAUDE_SLOW_MS: '700' })
  try {
    const { got, job } = s.run(reply(2))
    const r = await job.done
    assert.deepEqual([r.ok, r.said], [false, true])
    assert.match(r.reason, /^piece 2 of 2: failed twice: claude exited with code 1/)
    assert.deepEqual(order(got), [0])
    assert.ok(!got.join(' ').includes('Para 1'), got.join(' | '))
  } finally {
    s.done()
  }
})

test('the 3x cap applies per piece: each is cut, the next follows, and only the last ends with the rest-on-screen sentence', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'long', FAKE_CLAUDE_CHUNK: '60' })
  try {
    // Pieces of 500, 200 and 700 characters: caps of 1,500, 900 (the floor's) and 2,100, each its own.
    const lens = [500, 200, 700]
    const { got, job } = s.run(lens.map((len, i) => para(i, len)).join('\n'))
    const r = await job.done
    assert.equal(r.ok, true)
    assert.equal(r.capped, true)
    assert.ok(got.at(-1).endsWith('El resto está en la pantalla.'))
    assert.equal(got.join(' ').split('El resto').length, 2, 'said once')
    assert.deepEqual(order(got), [0, 1, 2])
    // Each piece cut close under three times its own length (at a sentence: "Bla bla bla." is 12 characters).
    const parts = got.join(' ').split(/ (?=RU\(Para)/)
    assert.equal(parts.length, 3)
    parts.forEach((part, i) => {
      const cap = 3 * Math.max(para(i, lens[i]).length, 300)
      assert.ok(part.length <= cap && part.length > cap - 50, `piece ${i}: ${part.length} of ${cap}`)
    })
  } finally {
    s.done()
  }
})

test('a tiny head that grows past three times itself is not cut: the cap has a floor, and the rest is said', T, async () => {
  // "Fixed in 0.30.1." becomes several times longer in Russian words; here the fake adds four sentences to it.
  const s = setup({ FAKE_CLAUDE_LONG_ON: 'Fixed in', FAKE_CLAUDE_LONG_N: '4' })
  try {
    const src = 'Fixed in 0.30.1.\n' + para(1, 750)
    const { got, job } = s.run(src, { split: splitReply })
    assert.equal(job.pieces, 2)
    const r = await job.done
    assert.deepEqual([r.ok, r.capped], [true, undefined])
    assert.match(got.join(' '), /^RU\(Fixed in 0\.30\.1\.\) Bla bla bla\./)
    assert.deepEqual(order(got), [1])
    assert.ok(!got.join(' ').includes('El resto'))
  } finally {
    s.done()
  }
})

test('a capped head never ends the reply: it is cut without the rest-on-screen sentence and the rest is said', T, async () => {
  const s = setup({ FAKE_CLAUDE_LONG_ON: 'Para 0 starts', FAKE_CLAUDE_CHUNK: '60' })
  try {
    const { got, job } = s.run(reply(3))
    const r = await job.done
    assert.equal(r.ok, true, r.reason)
    assert.equal(r.capped, undefined)
    assert.deepEqual(order(got), [0, 1, 2])
    assert.ok(!got.join(' ').includes('El resto'), 'only the last part may end with the rest-on-screen sentence')
    const head = got.join(' ').split('RU(Para 1')[0]
    assert.ok(head.length <= 3 * 300 + 2, 'the head is cut at three times the floor: ' + head.length)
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

test('the first-speech clock counts from the reply\'s start: a wait for a slot is inside it', T, async () => {
  const s = setup({ FAKE_CLAUDE_HANG_ON: 'Holder starts' }, { maxRuns: 1, idleMs: 3000 })
  try {
    const holder = s.run('Holder starts.')
    while (!s.runs().length) await sleep(10)
    const t0 = Date.now()
    const { got, job } = s.run('Alpha one.', { firstSentenceMs: 400 })
    const r = await Promise.race([job.done, sleep(2500).then(() => ({ ok: 'still waiting' }))])
    assert.deepEqual([r.ok, r.said], [false, false])
    assert.match(r.reason, /^no translated sentence within 0\.4 s/)
    assert.ok(Date.now() - t0 < 1500, String(Date.now() - t0))
    assert.deepEqual(got, [])
    void holder
  } finally {
    s.done()
  }
})

test('confirmSpeech: the first-speech clock runs past the last hand-over until spoken(); an abort meanwhile cancels', T, async () => {
  const s = setup()
  try {
    const late = (p) => Promise.race([p, sleep(1500).then(() => ({ ok: 'still waiting' }))])
    // Never spoken: all handed over, and still the bound fails it.
    let r = await late(s.run('Alpha one.', { firstSentenceMs: 300, confirmSpeech: true }).job.done)
    assert.deepEqual([r.ok, r.reason, r.said], [false, 'no translated sentence within 0.3 s', true])
    // Spoken in time: ok.
    const a = s.run('Alpha one.', { firstSentenceMs: 300, confirmSpeech: true })
    while (!a.got.length) await sleep(5)
    a.job.spoken()
    r = await late(a.job.done)
    assert.equal(r.ok, true)
    // Aborted while held: cancelled at once.
    const ac = new AbortController()
    const b = s.run('Alpha one.', { firstSentenceMs: 1000, confirmSpeech: true, signal: ac.signal })
    while (!b.got.length) await sleep(5)
    await sleep(50)
    ac.abort()
    r = await late(b.job.done)
    assert.deepEqual([r.ok, r.reason], [false, 'cancelled'])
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
    if (how === 'grow') return { ok: true, text: cyr(text.replace(/\{|\}/g, '')) + ' Слово.'.repeat(400) }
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
    assert.equal(job.pieces, 3)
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

test('a fix step\'s text is held to the piece\'s cap too: past it, cut at a sentence, ending with the rest-on-screen one', T, async () => {
  const { REST } = require('../lib/translate')
  const s = setup()
  const f = fixer('grow')
  try {
    const { got, job } = s.run('Alpha one. Beta {Mac} two.', { ...RU, fix: f.fix })
    const r = await job.done
    assert.deepEqual([r.ok, r.capped], [true, true], r.reason)
    const all = got.join(' ')
    assert.ok(all.length <= 3 * 300, String(all.length))
    assert.ok(all.endsWith(REST.ru), all.slice(-80))
    assert.ok(all.includes('Бета Мац тво.'))
  } finally {
    s.done()
  }
})

test('the cap after the fix step holds exactly, the rest-on-screen sentence included, also with the piece near its cap', async () => {
  const { REST } = require('../lib/translate')
  // A translator stub: the run gives 881 readable characters, then a sentence with a Latin word (kept for the fix).
  for (const said of [881, 600]) {
    const stub = {
      firstSentenceMs: 1000,
      checkStream: async () => null,
      translateStream: async (text, o) => {
        o.onText('Б'.repeat(said - 1) + '.')
        o.onText('Это {Mac} здесь.')
        return { ok: true, said: true, usage: null }
      },
    }
    const got = []
    const f = fixer('grow')
    const job = translateReply(stub, 'Short source.', { ...RU, fix: f.fix, onText: (t) => got.push(t), split: byLine })
    const r = await job.done
    assert.deepEqual([r.ok, r.capped], [true, true], r.reason)
    const all = got.join(' ')
    assert.ok(all.length <= 3 * 300, said + ': ' + all.length)
    if (said === 600) assert.ok(all.endsWith(REST.ru), 'room for it: the notice ends the reply')
  }
})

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

test('a first sentence kept back for the fix step does not stop the first-speech clock', T, async () => {
  const s = setup()
  const f = fixer('hang')
  try {
    const { got, job } = s.run('{Mac} one. Beta two.', { ...RU, fix: f.fix, firstSentenceMs: 400 })
    const r = await Promise.race([job.done, sleep(2500).then(() => ({ ok: 'still waiting' }))])
    assert.deepEqual([r.ok, r.said], [false, false])
    assert.match(r.reason, /^no translated sentence within 0\.4 s/)
    assert.deepEqual(got, [])
    assert.equal(f.calls[0].signal.aborted, true, 'the fix call is aborted with the reply')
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
