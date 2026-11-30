'use strict'
// The fake runtime the host's tests use keeps the real one's shape and refusals.

const test = require('node:test')
const assert = require('node:assert/strict')
const { createFakeRuntime } = require('./fake-runtime')

test('the fake has the real runtime\'s members and state shape', () => {
  // The real one on a computer it does not support: it starts no worker and touches no file.
  const real = require('../lib/runtime').createRuntime({}, {}, { facts: { platform: 'none', arch: 'none' } })
  real.close()
  const { createRuntime, fake } = createFakeRuntime()
  const rt = createRuntime({}, {})
  assert.deepEqual(Object.keys(rt).sort(), Object.keys(real).sort())
  const fields = Object.keys(rt.state()).sort()
  assert.deepEqual(fields, ['installing', 'phase', 'player', 'playing', 'queueLength', 'supported', 'testMode', 'voices', 'worker', 'workerPid'])
  for (const f of fields) assert.ok(f in real.state() || f === 'installing', `the real state has ${f}`)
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

test('the fake has the Recent list: setRecent calls onRecent, repeat answers only a listed id, stop takes an id', async () => {
  const { createRuntime, fake } = createFakeRuntime()
  const lists = []
  const rt = createRuntime({}, { onRecent: (l) => lists.push(l) })
  assert.deepEqual(rt.recent(), [])
  const row = { id: 'r', kind: 'reply', tabId: 't', label: 'Reply', text: 'Done.', lang: 'en', at: 1, result: 'played' }
  fake.setRecent([row])
  assert.deepEqual(lists, [[row]])
  rt.recent()[0].text = 'changed'
  assert.equal(rt.recent()[0].text, 'Done.') // a copy each call
  assert.deepEqual(await rt.repeat('r'), { result: 'played' })
  assert.deepEqual(await rt.repeat('x'), { result: 'failed', reason: 'not in the recent list' })
  rt.stop({ id: 'r' })
  assert.deepEqual(fake.calls, [['repeat', 'r'], ['repeat', 'x'], ['stop', { id: 'r' }]])
  assert.equal(rt.state().workerPid, 4242)
  assert.equal(rt.state().queueLength, 0)
})
