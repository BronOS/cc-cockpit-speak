'use strict'
// A stand-in for the runtime (lib/runtime.js, built separately) with the shape the host calls: state(),
// install, cancel, remove, say, stop, sample, recent, repeat, close, and onState / onPlaying / onRecent fed by the
// test. Records every call. Several hosts may share one stub (one per window, as with the one worker): every
// createRuntime adds its hooks, and events go to all of them.
// say resolves what the test queued in sayResults (default { result: 'played' }); it never rejects.
// With { keepRecent: true } each say is listed newest first (at most 20) and the list goes to every host, as the
// worker does.

const CALL_CAP = 2000

function stubRuntime(initial = {}, { keepRecent = false } = {}) {
  const calls = []
  let st = { phase: 'ready', voices: { en: true, ru: false }, installing: null, worker: 'up', player: 'afplay', supported: true, ...initial }
  const hooks = []
  const sayResults = []
  const repeatResults = []
  let list = []
  const record = (c) => {
    if (calls.length >= CALL_CAP) throw new Error('stub runtime: over ' + CALL_CAP + ' calls (a loop?)')
    calls.push(c)
  }
  const emitRecent = (l) => {
    list = l
    for (const h of hooks) if (typeof h.onRecent === 'function') h.onRecent(structuredClone(l))
  }
  const api = {
    state: () => st,
    install: (o) => (record(['install', o]), Promise.resolve()),
    cancel: () => (record(['cancel']), Promise.resolve()),
    remove: () => (record(['remove']), Promise.resolve()),
    say: (o) => {
      record(['say', o])
      if (keepRecent) {
        const it = { id: o.id, kind: o.kind, label: o.label, text: o.text, lang: o.lang, at: Date.now(), result: 'played' }
        if (o.tabId) it.tabId = o.tabId
        emitRecent([it, ...list].slice(0, 20))
      }
      return Promise.resolve(sayResults.shift() || { result: 'played' })
    },
    stop: (o) => void record(['stop', o]),
    sample: (o) => (record(['sample', o]), Promise.resolve({ result: 'played' })),
    recent: () => structuredClone(list),
    repeat: (id) => (record(['repeat', id]), Promise.resolve(repeatResults.shift() || { result: 'played' })),
    close: () => void record(['close']),
  }
  return {
    api,
    calls,
    sayResults,
    repeatResults,
    says: () => calls.filter((c) => c[0] === 'say').map((c) => c[1]),
    stops: () => calls.filter((c) => c[0] === 'stop').map((c) => c[1]),
    repeats: () => calls.filter((c) => c[0] === 'repeat').map((c) => c[1]),
    setState(patch) {
      st = { ...st, ...patch }
      for (const h of hooks) h.onState(st)
    },
    playing(e) {
      for (const h of hooks) h.onPlaying(e)
    },
    emitRecent,
    createRuntime(ctx, h) {
      hooks.push(h)
      record(['create'])
      return api
    },
  }
}

module.exports = { stubRuntime }
