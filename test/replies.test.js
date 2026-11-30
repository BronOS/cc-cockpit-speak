'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createReplies } = require('../lib/replies')

const T = { timeout: 5000 }
const tab = (tabId, status, toggles) => ({ tabId, status, ...(toggles ? { toggles } : {}) })

test('a newer reply makes the older one stale and aborts its translation', T, () => {
  const r = createReplies()
  r.sessions([tab('a', 'waiting', ['speak'])])
  const one = r.begin('a')
  const two = r.begin('a')
  assert.equal(one.signal.aborted, true)
  assert.equal(r.current('a', one.gen), false)
  assert.equal(r.current('a', two.gen), true)
})

test('a turn start stops only that tab; permission to working is the same turn', T, () => {
  const r = createReplies()
  r.sessions([tab('a', 'waiting', ['speak']), tab('b', 'waiting', ['speak'])])
  const a = r.begin('a')
  const b = r.begin('b')
  assert.deepEqual(r.sessions([tab('a', 'working', ['speak']), tab('b', 'waiting', ['speak'])]), ['a'])
  assert.equal(r.current('a', a.gen), false)
  assert.equal(r.current('b', b.gen), true)
  r.sessions([tab('b', 'needs-permission', ['speak'])])
  assert.deepEqual(r.sessions([tab('b', 'working', ['speak'])]), [])
})

test('a turn whose working was folded away (straight to needs-permission) still stops the reading', T, () => {
  const r = createReplies()
  r.sessions([tab('a', 'waiting', ['speak'])])
  const a = r.begin('a')
  assert.deepEqual(r.sessions([tab('a', 'needs-permission', ['speak'])]), ['a'])
  assert.equal(r.current('a', a.gen), false)
  assert.deepEqual(r.sessions([tab('a', 'working', ['speak'])]), [])
})

test('a list that still says working when the reply arrives does not stop it', T, () => {
  const r = createReplies()
  r.sessions([tab('a', 'working', ['speak'])])
  const a = r.begin('a')
  assert.deepEqual(r.sessions([tab('a', 'working', ['speak'])]), [])
  assert.deepEqual(r.sessions([tab('a', 'waiting', ['speak'])]), [])
  assert.equal(r.current('a', a.gen), true)
})

test('Speak switched off, or the tab gone, stops it; an older app without toggles is left alone', T, () => {
  const r = createReplies()
  r.sessions([tab('a', 'waiting', ['speak']), tab('b', 'waiting', ['speak']), tab('c', 'waiting')])
  assert.equal(r.onCount(), 2)
  assert.deepEqual(r.sessions([tab('a', 'waiting', []), tab('c', 'waiting')]).sort(), ['a', 'b'])
  assert.equal(r.own('b'), false)
  assert.equal(r.own('c'), true)
  assert.equal(r.onCount(), 0)
})

test('cancel and cancelAll make every pending reply stale; settle keeps current', T, () => {
  const r = createReplies()
  r.sessions([tab('a', 'waiting', ['speak']), tab('b', 'waiting', ['speak'])])
  const a = r.begin('a')
  r.cancel('a')
  assert.equal(r.current('a', a.gen), false)
  const b = r.begin('b')
  r.cancelAll()
  assert.equal(r.current('b', b.gen), false)
  const c = r.begin('b')
  r.settle('b', c.gen)
  assert.equal(r.current('b', c.gen), false)
})

test('garbage lists never throw', T, () => {
  const r = createReplies()
  assert.deepEqual(r.sessions(null), [])
  assert.deepEqual(r.sessions([null, 1, { tabId: 3 }]), [])
})
