'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { parse, statusText, statusJson } = require('../lib/cli')
const { defaults } = require('../lib/settings')

const T = { timeout: 5000 }

test('parse: status by default, stop, help, and nothing else', T, () => {
  assert.deepEqual(parse([]), { cmd: 'status' })
  assert.deepEqual(parse(['stop']), { cmd: 'stop' })
  assert.deepEqual(parse(['status', '--json']), { cmd: 'status', json: true })
  assert.deepEqual(parse(['--json']), { cmd: 'status', json: true })
  assert.match(parse(['stop', '--json']).error, /too many/)
  assert.deepEqual(parse(['--help']), { cmd: 'help' })
  assert.match(parse(['play']).error, /unknown command: play/)
  assert.match(parse(['stop', 'now']).error, /too many/)
})

test('status prints the runtime state and the last error', T, () => {
  const st = { phase: 'ready', voices: { en: true, ru: true }, worker: 'up', player: 'afplay', supported: true }
  const out = statusText({ st, s: defaults(), last: { error: 'translation: the translation took over 30 s' }, onTabs: 2 })
  assert.match(out, /Voices: +ready \(English, Russian\)/)
  assert.match(out, /Worker: +up/)
  assert.match(out, /Player: +afplay/)
  assert.match(out, /2 tabs on in this window/)
  assert.match(out, /Translation: +off/)
  assert.match(out, /Last error: +translation: the translation took over 30 s/)
})

test('status names the picked language', T, () => {
  const st = { phase: 'ready', voices: { en: true, ru: false }, worker: 'up', player: 'afplay', supported: true }
  const s = { ...defaults(), translate: { to: 'pt-br', model: 'haiku', effort: 'low' } }
  assert.match(statusText({ st, s }), /Translation: +into Portuguese \(Brazil\) with haiku, effort low/)
})

test('status while installing, missing, failed, unsupported and in server mode', T, () => {
  const inst = statusText({ st: { phase: 'installing', installing: { lang: 'en', step: 'Kokoro model', done: 182, total: 337 } } })
  assert.match(inst, /installing English: Kokoro model \(182 of 337\)/)
  assert.match(statusText({ st: { phase: 'missing' } }), /not installed/)
  assert.match(statusText({ st: { phase: 'error', error: 'uv: checksum mismatch' } }), /error: uv: checksum mismatch/)
  assert.match(statusText({ st: { phase: 'missing', supported: false } }), /not supported on this computer/)
  assert.match(statusText({ st: {}, serverMode: true }), /desktop app only/)
  assert.match(statusText({ st: {} }), /Last error: +none/)
})

test('status --json: phase, voices, player, worker pid, queue length, the last error; test mode said', T, () => {
  const st = { phase: 'ready', voices: { en: true, ru: false }, worker: 'up', workerPid: 4242, queueLength: 1, player: 'paplay' }
  const j = JSON.parse(statusJson({ st, s: defaults(), last: { error: 'x' }, onTabs: 1, testMode: true }))
  assert.equal(j.phase, 'ready')
  assert.deepEqual(j.voices, { en: true, ru: false })
  assert.equal(j.player, 'paplay')
  assert.equal(j.workerPid, 4242)
  assert.equal(j.queueLength, 1)
  assert.equal(j.lastError, 'x')
  assert.equal(j.testMode, true)
  assert.equal(JSON.parse(statusJson({ st: {} })).workerPid, null)
  assert.match(statusText({ st, s: defaults(), testMode: true }), /TEST MODE/)
})
