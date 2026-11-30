'use strict'
// A fake plugin ctx with the parts Speak uses: appStorage, sessions (onReply, onChange, list), tabToggles,
// settingsPage, cli, services, log. The test drives it: reply(), sessions(), markerClick(), openPage(), ccc().

function fakeCtx({ serverMode = false, sessions = [], groups = null, noToggles = false } = {}) {
  const store = new Map()
  const L = { reply: [], change: [], marker: [], page: [] }
  const busy = []
  const unavailable = []
  const logs = []
  let cli = null
  const ctx = {
    pluginId: 'bronos.speak',
    appDataDir: require('node:os').tmpdir(),
    serverMode,
    log: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) },
    appStorage: {
      get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
      set: async (k, v) => void store.set(k, structuredClone(v)),
      delete: async (k) => void store.delete(k),
      keys: async () => [...store.keys()],
    },
    sessions: {
      onReply: (l) => (L.reply.push(l), () => (L.reply = L.reply.filter((x) => x !== l))),
      onChange: (l) => (L.change.push(l), () => (L.change = L.change.filter((x) => x !== l))),
      list: async () => sessions,
    },
    tabToggles: noToggles
      ? undefined
      : {
          setBusy: (tabId, id, b) => void busy.push([tabId, id, b]),
          setUnavailable: (id, reason) => void unavailable.push([id, reason]),
          onMarkerClick: (l) => (L.marker.push(l), () => {}),
        },
    settingsPage: { onOpen: (l) => (L.page.push(l), () => {}) },
    cli: { register: (name, h) => ((cli = { name, h }), () => {}) },
    services: {
      use: (name) => ({
        groups: async () => {
          if (name !== 'inbox' || groups === null) throw new Error('no provider of ' + name)
          return groups
        },
      }),
    },
  }
  return {
    ctx,
    store,
    busy,
    unavailable,
    logs,
    reply: (r) => L.reply.forEach((l) => l(r)),
    sessions: (list) => L.change.forEach((l) => l(list)),
    markerClick: (e) => L.marker.forEach((l) => l(e)),
    ccc: (argv) => cli.h(argv, { stdin: '', cwd: '/' }),
    get cliName() {
      return cli && cli.name
    },
    openPage(scope = 'app') {
      const posted = []
      const msg = []
      const close = []
      const page = {
        scope,
        post: (m) => void posted.push(structuredClone(m)),
        onMessage: (l) => (msg.push(l), () => {}),
        onClose: (l) => (close.push(l), () => {}),
      }
      L.page.forEach((l) => l(page))
      return { posted, send: (m) => msg.forEach((l) => l(m)), close: () => close.forEach((l) => l()) }
    },
  }
}

/** Lets queued promise callbacks and immediates run. */
const settle = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}

/** Waits until fn() is truthy (polling), at most ms. */
async function until(fn, ms = 3000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timed out waiting')
}

module.exports = { fakeCtx, settle, until }
