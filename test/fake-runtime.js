'use strict'
// A fake of lib/runtime.js for the host's tests: the same shape as createRuntime, no Python, no sound.
//
//   const { createRuntime, fake } = createFakeRuntime({ phase: 'ready' })
//   createRuntime(ctx, { onState, onPlaying, onRecent })   // what the host calls; returns fake.runtime
//   fake.calls                                    // [['say', req], ['stop', req], ['install', req], ...] in order
//   fake.setState({ phase: 'installing', installing: { lang: 'en', step: 'models', done: 1, total: 2 } })
//   fake.playing({ id, tabId, playing, piece?, pieces?, leftMs? })   // as the worker's broadcast
//   fake.setRecent([{ id, kind, label, text, lang, at, result? }])   // the list recent() returns; calls onRecent
//   fake.repeatResult                             // what repeat(id) of a listed id resolves (default played)
//   fake.finish(id, 'played' | ..., reason?)      // answers a pending say; or { autoFinish: 'played' } answers at once
//   append(id, text) and end(id) are recorded, and true only for a streamed say still pending (as the real one)
//
// say() checks its request like the real one (lib/runtime.js sayMessage) and never rejects.

const { sayMessage } = require('../lib/runtime')

const READY = Object.freeze({
  phase: 'ready',
  voices: { en: true, ru: false },
  installing: null,
  worker: 'up',
  player: 'afplay',
  supported: true,
  workerPid: 4242,
  queueLength: 0,
  playing: null,
  testMode: false,
})

function createFakeRuntime(initial = {}, { autoFinish = null } = {}) {
  let st = { ...READY, ...initial }
  let listeners = { onState: null, onPlaying: null, onRecent: null }
  let list = []
  const calls = []
  const pending = new Map()
  const streams = new Set()
  let closed = false
  const emit = () => listeners.onState && listeners.onState(runtime.state())

  const runtime = {
    state: () => JSON.parse(JSON.stringify(st)),
    install(req = {}) {
      calls.push(['install', req])
      return Promise.resolve(fake.installResult)
    },
    cancel() {
      calls.push(['cancel'])
    },
    remove() {
      calls.push(['remove'])
      return Promise.resolve({ ok: true })
    },
    say(req) {
      calls.push(['say', req])
      const msg = sayMessage(req)
      if (typeof msg === 'string') return Promise.resolve({ result: 'failed', reason: msg })
      if (closed) return Promise.resolve({ result: 'failed', reason: 'the runtime is closed' })
      if (st.phase !== 'ready') return Promise.resolve({ result: 'failed', reason: 'the voices are not installed' })
      if (msg.lang === 'ru' && !st.voices.ru) return Promise.resolve({ result: 'failed', reason: 'the Russian voices are not installed' })
      if (autoFinish) return Promise.resolve({ result: autoFinish })
      if (msg.stream) streams.add(msg.id)
      return new Promise((resolve) => pending.set(msg.id, resolve))
    },
    append(id, text) {
      calls.push(['append', id, text])
      return streams.has(id) && pending.has(id)
    },
    end(id) {
      calls.push(['end', id])
      return streams.has(id) && pending.has(id)
    },
    stop(req = {}) {
      calls.push(['stop', req])
    },
    recent() {
      return list.map((r) => ({ ...r }))
    },
    repeat(id) {
      calls.push(['repeat', id])
      if (!list.some((r) => r.id === id)) return Promise.resolve({ result: 'failed', reason: 'not in the recent list' })
      if (closed) return Promise.resolve({ result: 'failed', reason: 'the runtime is closed' })
      return Promise.resolve(fake.repeatResult)
    },
    sample(req = {}) {
      calls.push(['sample', req])
      return Promise.resolve({ result: 'played' })
    },
    close() {
      calls.push(['close'])
      closed = true
      for (const r of pending.values()) r({ result: 'stopped', reason: 'the runtime is closed' })
      pending.clear()
    },
  }

  const fake = {
    runtime,
    calls,
    installResult: { ok: true },
    repeatResult: { result: 'played' },
    setRecent(rows) {
      list = rows.map((r) => ({ ...r }))
      if (listeners.onRecent) listeners.onRecent(runtime.recent())
    },
    pending: () => [...pending.keys()],
    setState(patch) {
      st = { ...st, ...patch }
      emit()
    },
    playing(e) {
      if (listeners.onPlaying) listeners.onPlaying(e)
    },
    finish(id, result = 'played', reason) {
      const r = pending.get(id)
      if (!r) throw new Error(`no pending say with id ${id}`)
      pending.delete(id)
      r(reason ? { result, reason } : { result })
    },
  }

  function createRuntime(ctx, l = {}) {
    listeners = { onState: l.onState || null, onPlaying: l.onPlaying || null, onRecent: l.onRecent || null }
    fake.ctx = ctx
    return runtime
  }

  return { createRuntime, fake }
}

module.exports = { createFakeRuntime, READY }
