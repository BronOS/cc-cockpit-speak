'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createTranslator, argvFor, checkPick, missingFlags, REQUIRED_FLAGS, TIMEOUT_MS } = require('../lib/translate')
const { processes } = require('./helpers/processes')

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude')
const T = { timeout: 10000 }
const PICK = { to: 'ru', model: 'haiku', effort: 'default' }

function setup(env, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speak-tr-'))
  const log = path.join(dir, 'argv.jsonl')
  const p = processes({ FAKE_CLAUDE_ARGV: log, ...env })
  const tr = createTranslator({ spawn: p.spawn, cwd: dir, bin: FAKE, ...opts })
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  return { tr, runs, done: () => (p.killAll(), fs.rmSync(dir, { recursive: true, force: true })) }
}

test('the argv: no tools, hooks or MCP, the text never in it, default effort passes no --effort', T, () => {
  const a = argvFor({ bin: 'claude', ...PICK })
  assert.deepEqual(a.slice(0, 4), ['claude', '-p', '--model', 'haiku'])
  for (const f of ['--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence']) assert.ok(a.includes(f), f)
  assert.equal(a[a.indexOf('--tools') + 1], '')
  assert.equal(a[a.indexOf('--permission-prompts') + 1], 'none')
  assert.equal(a[a.indexOf('--output-format') + 1], 'text')
  assert.ok(!a.includes('--effort'))
  assert.deepEqual(argvFor({ bin: 'claude', ...PICK, effort: 'high' }).slice(4, 6), ['--effort', 'high'])
  for (const f of REQUIRED_FLAGS) assert.ok(a.includes(f), 'required flag used: ' + f)
})

test('a model or effort off the lists is refused, never passed through', T, () => {
  assert.equal(checkPick({ ...PICK, model: '--dangerously-skip-permissions' }).ok, false)
  assert.equal(checkPick({ ...PICK, model: 'fable' }).ok, false)
  assert.equal(checkPick({ ...PICK, effort: 'max' }).ok, false)
  assert.equal(checkPick({ ...PICK, to: 'de' }).ok, false)
  assert.equal(checkPick(PICK).ok, true)
})

test('missingFlags reads a real-looking help text', T, () => {
  const help = '  -p, --print   Print\n  --model <model>  M\n  --tools <tools...>  T\n'
  assert.deepEqual(missingFlags(help, ['-p', '--model', '--tools', '--safe-mode']), ['--safe-mode'])
  assert.deepEqual(missingFlags(undefined, ['-p']), ['-p'])
})

test('translates: the text on stdin, the answer from stdout, help checked first', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'ok' })
  try {
    const r = await s.tr.translate('Hello there.', PICK)
    assert.deepEqual(r, { ok: true, text: 'RU(Hello there.)' })
    const runs = s.runs()
    assert.deepEqual(runs[0], ['--help'])
    assert.ok(!runs[1].includes('Hello there.'))
  } finally {
    s.done()
  }
})

test('a claude that hangs past the timeout is killed and gives a reason', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'hang' }, { timeoutMs: 400 })
  try {
    const t0 = Date.now()
    const r = await s.tr.translate('Hello.', PICK)
    assert.equal(r.ok, false)
    assert.match(r.reason, /took over 0\.4 s/)
    assert.ok(Date.now() - t0 < 5000)
  } finally {
    s.done()
  }
})

test('the default timeout is 30 s', T, () => {
  assert.equal(TIMEOUT_MS, 30000)
})

test('a claude missing a flag is refused with the reason, and nothing is translated', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_HELP_DROP: '--safe-mode' })
  try {
    const r = await s.tr.translate('Hello.', PICK)
    assert.equal(r.ok, false)
    assert.match(r.reason, /lacks --safe-mode/)
    assert.equal(s.runs().length, 1)
  } finally {
    s.done()
  }
})

test('an effort pick needs --effort in help', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_HELP_DROP: '--effort' })
  try {
    assert.equal((await s.tr.translate('Hello.', PICK)).ok, true)
    const r = await s.tr.translate('Hello.', { ...PICK, effort: 'low' })
    assert.match(r.reason, /lacks --effort/)
  } finally {
    s.done()
  }
})

test('a claude that printed the translation and then failed: the reason never carries stdout', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'print-fail' })
  try {
    const r = await s.tr.translate('Secret-Marker-55 is done.', PICK)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'claude exited with code 1')
    assert.ok(!r.reason.includes('Secret-Marker-55'))
  } finally {
    s.done()
  }
})

test('a translation is at most 3 times its source, cut at a sentence, then the rest-on-screen sentence', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'long' })
  try {
    const src = 'Hello there.'
    const r = await s.tr.translate(src, PICK)
    assert.equal(r.ok, true)
    assert.ok(r.text.length <= 3 * src.length, r.text.length + ' chars')
    assert.ok(r.text.endsWith('Остальное на экране.'), r.text)
  } finally {
    s.done()
  }
  const { capLength } = require('../lib/translate')
  assert.equal(capLength('Short.', 100, 'R.'), 'Short.')
  assert.equal(capLength('One. Two. Three. Four.', 14, 'R.'), 'One. Two. R.')
  assert.equal(capLength('nopunctuation here at all', 20, 'R.'), 'nopunctuation R.')
  assert.equal(capLength('abcdefghij', 4, 'R.'), 'a R.')
})

test('every language of the table has a name, a prompt, a rest sentence, and is a pick', T, () => {
  const LANG = require('../lib/languages')
  const { PROMPTS, REST } = require('../lib/translate')
  for (const l of LANG.LANGUAGES) {
    assert.ok(l.name && l.prompt, l.code)
    assert.match(PROMPTS[l.code], new RegExp('^You translate text into ' + l.prompt + ' for '), l.code)
    assert.ok(REST[l.code] && REST[l.code] === l.rest, l.code)
    assert.equal(checkPick({ ...PICK, to: l.code }).ok, true, l.code)
  }
  assert.ok(!PROMPTS.ru.includes('from English'), 'English is a target too: the Russian prompt names no source')
  assert.match(PROMPTS.hi, /Devanagari/)
  assert.match(PROMPTS.en, /for an English voice/)
  assert.equal(argvFor({ bin: 'claude', ...PICK, to: 'pt-br' }).at(-1), PROMPTS['pt-br'])
})

test('a long Hindi translation is cut at its full stop (the danda)', T, () => {
  const { capLength } = require('../lib/translate')
  assert.equal(capLength('एक दो। तीन चार। पांच छह।', 20, 'R।'), 'एक दो। तीन चार। R।')
})

test('a failing claude says why; an empty answer is a failure', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'fail' })
  try {
    const r = await s.tr.translate('Hello.', PICK)
    assert.equal(r.ok, false)
    assert.match(r.reason, /code 1: Error: something broke/)
  } finally {
    s.done()
  }
  const e = setup({ FAKE_CLAUDE_MODE: 'empty' })
  try {
    assert.deepEqual(await e.tr.translate('Hello.', PICK), { ok: false, reason: 'claude answered nothing' })
  } finally {
    e.done()
  }
})

test('no claude on PATH', T, async () => {
  const tr = createTranslator({ spawn: () => { throw new Error('ENOENT') }, cwd: os.tmpdir() })
  const r = await tr.translate('Hello.', PICK)
  assert.equal(r.ok, false)
  assert.match(r.reason, /not on your login-shell PATH/)
})

test('an abort kills the run (a newer reply, the next prompt)', T, async () => {
  const s = setup({ FAKE_CLAUDE_MODE: 'hang' })
  try {
    const ac = new AbortController()
    const p = s.tr.translate('Hello.', { ...PICK, signal: ac.signal })
    setTimeout(() => ac.abort(), 300)
    assert.deepEqual(await p, { ok: false, reason: 'cancelled' })
  } finally {
    s.done()
  }
})
