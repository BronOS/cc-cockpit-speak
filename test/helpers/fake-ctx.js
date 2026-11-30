'use strict'
// A fake plugin ctx with the parts Speak uses: appStorage, sessions (onReply, onChange, list), tabToggles,
// settingsPage, cli, services, log. The test drives it: reply(), sessions(), markerClick(), openPage(), ccc().

function fakeCtx({ serverMode = false, sessions = [], groups = null, noToggles = false, appDataDir, projectDir = '/Users/someone/Projects/cc-cockpit', noPanels = false, allTabs, noFocus = false } = {}) {
  const store = new Map()
  const L = { reply: [], change: [], allChange: [], marker: [], page: [], panel: [], action: [] }
  // Every window's Claude tabs (list and onChange with { scope: 'all' }); by default this window's own.
  let all = allTabs || sessions.map((s) => ({ tabId: s.tabId, own: true, project: { name: require('node:path').basename(projectDir) }, status: s.status }))
  const focusCalls = []
  const panelPosts = []
  const headers = []
  const busy = []
  const unavailable = []
  const logs = []
  let cli = null
  const ctx = {
    pluginId: 'bronos.speak',
    appDataDir: appDataDir || require('node:os').tmpdir(),
    projectDir,
    serverMode,
    panels: noPanels
      ? undefined
      : {
          post: (id, m, o) => void panelPosts.push({ id, m: structuredClone(m), view: o && o.view }),
          onMessage: (id, l) => (L.panel.push([id, l]), () => {}),
          header: (id, h) => void headers.push({ id, h: structuredClone(h) }),
          onAction: (id, l) => (L.action.push([id, l]), () => {}),
          show: () => {},
        },
    log: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) },
    appStorage: {
      get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
      set: async (k, v) => void store.set(k, structuredClone(v)),
      delete: async (k) => void store.delete(k),
      keys: async () => [...store.keys()],
    },
    sessions: {
      onReply: (l) => (L.reply.push(l), () => (L.reply = L.reply.filter((x) => x !== l))),
      onChange: (l, o) =>
        o && o.scope === 'all'
          ? (L.allChange.push(l), () => (L.allChange = L.allChange.filter((x) => x !== l)))
          : (L.change.push(l), () => (L.change = L.change.filter((x) => x !== l))),
      list: async (o) => (o && o.scope === 'all' ? structuredClone(all) : sessions),
      ...(noFocus
        ? {}
        : {
            focus: async (tabId) => {
              focusCalls.push(tabId)
              return all.some((s) => s.tabId === tabId)
            },
          }),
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
    panelPosts,
    headers,
    focusCalls,
    /** Every window's tabs change (a tab closed in another window, say). */
    allSessions(list) {
      all = list
      L.allChange.forEach((l) => l(structuredClone(list)))
    },
    /** Set what focus() and list({ scope: 'all' }) know without telling the listeners (a tab gone between events). */
    setAllQuietly(list) {
      all = list
    },
    /** A message from the panel's page in a view ('desktop' or 'web:<n>'). */
    panel: (m, view = 'desktop') => L.panel.forEach(([id, l]) => l(m, { view, access: 'owner' })),
    panelAction: (actionId) => L.action.forEach(([id, l]) => l(actionId, { view: 'desktop', access: 'owner' })),
    /** The same, from a given { view, access } (a guest's view). */
    panelFrom: (m, from) => L.panel.forEach(([id, l]) => l(m, from)),
    panelActionFrom: (actionId, from) => L.action.forEach(([id, l]) => l(actionId, from)),
    /** The last state message the panel got (to every view). */
    panelState: () => {
      const s = panelPosts.filter((p) => p.m && p.m.type === 'state' && !p.view)
      return s.length ? s[s.length - 1].m : null
    },
    /** What the panel's card shows now: the last 'now' message, or the last state's. */
    panelNow: () => {
      const s = panelPosts.filter((p) => p.m && (p.m.type === 'now' || p.m.type === 'state') && !p.view)
      return s.length ? s[s.length - 1].m.now : null
    },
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
