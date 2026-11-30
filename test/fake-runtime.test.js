'use strict'
// The fake runtime the host's tests use keeps the real one's shape and refusals.

const test = require('node:test')
const assert = require('node:assert/strict')
const { createFakeRuntime } = require('./fake-runtime')

const KEYS = ['state', 'install', 'cancel', 'remove', 'say', 'stop', 'sample', 'close']

test('the fake has the real runtime\'s members and state shape', () => {
  const real = require('../lib/runtime')
  assert.equal(typeof real.createRuntime, 'function')
  const { createRuntime, fake } = createFakeRuntime()
  const rt = createRuntime({}, {})
  assert.deepEqual(Object.keys(rt).sort(), [...KEYS].sort())
  assert.deepEqual(Object.keys(rt.state()).sort(), ['installing', 'phase', 'player', 'supported', 'voices', 'worker'])
  assert.equal(fake.runtime, rt)
})

test('say is pending until finish, checks like the real one, and close answers stopped', async () => {
  const states = []
  const playing = []
  const { createRuntime, fake } = createFakeRuntime()
  const rt = createRuntime({}, { onState: (s) => states.push(s), onPlaying: (p) => playing.push(p) })
  const p = rt.say({ id: 'a', kind: 'reply', tabId: 't', text: 'Hi.', lang: 'en', voice: 'af_heart', speed: 1 })
  assert.deepEqual(fake.pending(), ['a'])
  fake.playing({ id: 'a', tabId: 't', playing: true })
  fake.finish('a', 'replaced')
  assert.deepEqual(await p, { result: 'replaced' })
  assert.deepEqual(playing, [{ id: 'a', tabId: 't', playing: true }])
  assert.equal((await rt.say({ id: 'b', kind: 'reply', text: 'Hi.', lang: 'en', voice: 'nobody' })).result, 'failed')
  assert.equal((await rt.say({ id: 'c', kind: 'reply', text: 'Привет.', lang: 'ru', voice: 'xenia' })).reason, 'the Russian voices are not installed')
  fake.setState({ phase: 'missing' })
  assert.equal(states.at(-1).phase, 'missing')
  assert.equal((await rt.say({ id: 'd', kind: 'inbox', key: 'k', text: 'Mail.', lang: 'en', voice: 'af_heart' })).result, 'failed')
  fake.setState({ phase: 'ready' })
  const q = rt.say({ id: 'e', kind: 'inbox', key: 'k', text: 'Mail.', lang: 'en', voice: 'af_heart' })
  rt.close()
  assert.equal((await q).result, 'stopped')
  assert.deepEqual(fake.calls.map((c) => c[0]), ['say', 'say', 'say', 'say', 'say', 'close'])
})

test('autoFinish answers every say at once', async () => {
  const { createRuntime } = createFakeRuntime({}, { autoFinish: 'played' })
  const rt = createRuntime({}, {})
  assert.deepEqual(await rt.say({ id: 'a', kind: 'reply', text: 'Hi.', lang: 'en', voice: 'af_heart' }), { result: 'played' })
})
