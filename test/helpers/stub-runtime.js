'use strict'
// A stand-in for the runtime (lib/runtime.js, built separately) with the shape the host calls: state(),
// install, cancel, remove, say, stop, sample, close, and onState / onPlaying fed by the test. Records every call.
// say resolves what the test queued in sayResults (default { result: 'played' }); it never rejects.

function stubRuntime(initial = {}) {
  const calls = []
  let st = { phase: 'ready', voices: { en: true, ru: false }, installing: null, worker: 'up', player: 'afplay', supported: true, ...initial }
  let hooks = null
  const sayResults = []
  const api = {
    state: () => st,
    install: (o) => (calls.push(['install', o]), Promise.resolve()),
    cancel: () => (calls.push(['cancel']), Promise.resolve()),
    remove: () => (calls.push(['remove']), Promise.resolve()),
    say: (o) => (calls.push(['say', o]), Promise.resolve(sayResults.shift() || { result: 'played' })),
    stop: (o) => void calls.push(['stop', o]),
    sample: (o) => (calls.push(['sample', o]), Promise.resolve({ result: 'played' })),
    close: () => void calls.push(['close']),
  }
  return {
    calls,
    sayResults,
    says: () => calls.filter((c) => c[0] === 'say').map((c) => c[1]),
    stops: () => calls.filter((c) => c[0] === 'stop').map((c) => c[1]),
    setState(patch) {
      st = { ...st, ...patch }
      if (hooks) hooks.onState(st)
    },
    playing(e) {
      if (hooks) hooks.onPlaying(e)
    },
    createRuntime(ctx, h) {
      hooks = h
      calls.push(['create'])
      return api
    },
  }
}

module.exports = { stubRuntime }
