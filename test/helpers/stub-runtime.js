'use strict'
// A stand-in for the runtime (lib/runtime.js, built separately) with the shape the host calls: state(),
// install, cancel, remove, say, stop, sample, recent, repeat, close, and onState / onPlaying / onRecent fed by the
// test. Records every call. Several hosts may share one stub (one per window, as with the one worker): every
// createRuntime adds its hooks, and events go to all of them.
// say resolves what the test queued in sayResults (default { result: 'played' }); it never rejects. A streamed say
// (stream: true) stays pending, as the worker's does, until end(id) (it then resolves like any say), a stop covering
// it ('stopped'), or the test's finish(id, result); starve(id, bool) calls its onStarved as the worker's report would.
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
  const streams = new Map() // id -> { tabId, resolve, onStarved }: streamed says not ended yet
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
    say: (o, opts = {}) => {
      record(['say', o])
      if (keepRecent) {
        const it = { id: o.id, kind: o.kind, label: o.label, text: o.text, lang: o.lang, at: Date.now(), result: 'played' }
        if (o.tabId) it.tabId = o.tabId
        emitRecent([it, ...list].slice(0, 20))
      }
      if (o.stream === true) return new Promise((resolve) => streams.set(o.id, { tabId: o.tabId, resolve, onStarved: opts.onStarved }))
      return Promise.resolve(sayResults.shift() || { result: 'played' })
    },
    append: (id, text) => (record(['append', id, text]), streams.has(id)),
    end: (id) => {
      record(['end', id])
      const st = streams.get(id)
      if (!st) return false
      streams.delete(id)
      st.resolve(sayResults.shift() || { result: 'played' })
      return true
    },
    stop: (o) => {
      record(['stop', o])
      for (const [id, st] of [...streams]) {
        if (o && typeof o.id === 'string' ? o.id !== id : o && typeof o.tabId === 'string' && o.tabId !== st.tabId) continue
        if (o && typeof o.kind === 'string' && o.kind !== 'reply') continue
        streams.delete(id)
        st.resolve({ result: 'stopped' })
      }
    },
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
    appends: () => calls.filter((c) => c[0] === 'append').map((c) => [c[1], c[2]]),
    ends: () => calls.filter((c) => c[0] === 'end').map((c) => c[1]),
    /** Ends a streamed say the way the worker would on its own (replaced, played): its say() resolves. */
    finish(id, result = 'played') {
      const st = streams.get(id)
      if (!st) throw new Error('no open streamed say ' + id)
      streams.delete(id)
      st.resolve({ result })
    },
    open: () => [...streams.keys()],
    starve(id, on = true) {
      const st = streams.get(id)
      if (!st) throw new Error('no open streamed say ' + id)
      if (typeof st.onStarved === 'function') st.onStarved(on)
    },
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
