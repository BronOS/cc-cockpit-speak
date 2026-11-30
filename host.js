'use strict'
// Speak's host: what is said and when. Claude's replies come from the app (ctx.sessions.onReply), only from tabs
// where the person switched "Read replies aloud" on (core keeps that switch and delivers nothing else); new Inbox
// items and upcoming meetings come through lib/announce.js. Each text is cleaned for speech (lib/clean.js),
// translated when the person asked for it (lib/translate.js), and handed to the voice runtime (lib/runtime.js:
// the one worker for the app, its queue, the player). A translated reply is handed over sentence by sentence while
// the translation is written; an announcement (one sentence) once it is translated. The settings page and ccc speak
// are here too.
//
// Rules this file keeps:
//  - Never a say without an event: a reply only from onReply, an announcement only from the announcer.
//  - Server mode (ctx.serverMode): the speakers are the server's, so nothing starts: no runtime, no announcer, and
//    the page and ccc speak say why.
//  - Stale work is never said: a newer reply, a turn start, Speak switched off, a marker click, the tab closing,
//    Pause all or ccc speak stop each make the pending reply stale (lib/replies.js) and kill its translation.
//    Pause all and ccc speak stop are app-wide: the time of the last stop is in appStorage, and work started
//    before it is dropped in every window.
//  - Settings are read from appStorage on every use (lib/settings.js): another window may have saved since.
//  - Nothing here throws into the app: every listener catches and records the error for the status.

const crypto = require('node:crypto')
const { toSpeech, limitSpeech } = require('./lib/clean')
const { createTranslator, MODELS, EFFORTS } = require('./lib/translate')
const { translateReply } = require('./lib/pieces')
const SET = require('./lib/settings')
const { createReplies, TOGGLE } = require('./lib/replies')
const CLI = require('./lib/cli')
const REC = require('./lib/recent')
const LANG = require('./lib/languages')

const STOPPED_KEY = 'stoppedAt' // lib/runtime.js KEY_STOPPED reads it too, at a worker's hello
const SETTINGS_POLL_MS = 5000
const GROUPS_TIMEOUT_MS = 3000
const MAX_REASON = 120
const MAX_ERROR = 300
const DESKTOP_ONLY = 'Speak works in the desktop app only: in server mode the speakers would be the server\'s.'
const PANEL = 'recent'
// What the announcer may hand over: new Inbox items, upcoming meetings, and Autopilot picking up a task.
const ANNOUNCED = ['inbox', 'calendar', 'autopilot']
const NO_RUNTIME = 'The voice runtime is missing from this copy of Speak (lib/runtime.js); reinstall the plugin.'

const why = (e) => (e && e.message ? e.message : String(e))
const cut = (s, n) => {
  const t = String(s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

/** A module of this plugin that another part of the build adds; null while it is not there yet. */
function optional(rel) {
  try {
    return require(rel)
  } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND' && String(e.message).includes(rel.replace(/^\.\//, ''))) return null
    throw e
  }
}

/** The reason the tab menu's switch is greyed out, or null when Speak can read replies. */
function unavailableReason(st) {
  if (!st) return NO_RUNTIME.slice(0, MAX_REASON)
  if (st.supported === false) return 'Speak is not supported on this computer'
  if (st.phase === 'ready' && st.voices && st.voices.en) return null
  if (st.phase === 'installing') return 'The voices are being installed (Settings › Plugins › Speak)'
  if (st.phase === 'error') return cut('Speak: ' + (st.error || 'error'), MAX_REASON)
  return 'Install the voices first (Settings › Plugins › Speak)'
}

/**
 * createSpeak(ctx, deps): deps are for tests (createRuntime, createAnnouncer, voices, spawn); the app passes none
 * and the real modules are loaded.
 */
function createSpeak(ctx, deps = {}) {
  const disposers = []
  const timers = []
  const pendingAnnouncements = new Set()
  let announcer = null
  const pages = new Set()
  const last = { error: null, result: null }
  // The Recent panel: the runtime's latest list and what is playing, in memory only (lib/recent.js).
  let recentList = []
  let nowPlaying = null
  let headerPaused = null
  let lastPanelKey = null
  // Go to tab: the Claude tabs of every window (null while unknown: then no tab is shown as closed), and tabs a
  // focus found gone.
  const hasFocus = !!ctx.sessions && typeof ctx.sessions.focus === 'function'
  let openTabs = null
  const closedTabs = new Set()
  // A tab's project name as the app shows it (every window's summaries); the folder's name until it is known.
  const projectNames = new Map()
  const tabNames = new Map()
  const project = REC.projectName(ctx.projectDir)
  const hasPanels = !!ctx.panels && typeof ctx.panels.post === 'function' && typeof ctx.panels.onMessage === 'function'
  const serverMode = ctx.serverMode === true
  // Test mode is the runtime's (a test-mode.json in the plugin's data folder makes the worker record pieces instead
  // of playing them); the host only says so. Nothing here reads an environment variable: the app starts plugin hosts
  // with an allow-listed env, and a switch naming a claude to run would let any same-user writer pick the binary.
  const testMode = () => {
    const st = state()
    return !!st && st.testMode === true
  }
  const hasToggles = typeof ctx.tabToggles === 'object' && ctx.tabToggles !== null
  const log = ctx.log || { info() {}, warn() {}, error() {} }

  const keep = (d) => {
    if (typeof d === 'function') disposers.push(d)
  }

  function fail(text) {
    last.error = cut(text, MAX_ERROR)
    log.warn('speak: ' + last.error)
    pushState()
    pushPanel()
  }

  function noteResult(kind, res) {
    if (!res || typeof res !== 'object') return
    last.result = kind + ': ' + res.result + (res.reason ? ' (' + res.reason + ')' : '')
    if (res.result === 'failed') fail(kind + ': ' + (res.reason || 'the voice failed'))
  }

  // ---- ccc speak, registered first: it answers in every mode ----

  let runtime = null
  const replies = createReplies()
  let cached = SET.defaults()
  const voices = () => {
    if (deps.voices) return deps.voices
    const pins = optional('./lib/pins')
    const v = pins && pins.VOICES
    // One list per language of the table (empty when the pins have none for it).
    return Object.fromEntries(LANG.CODES.map((code) => [code, v && typeof v === 'object' && Array.isArray(v[code]) ? v[code] : []]))
  }
  async function fresh() {
    const was = cached.paused
    cached = await SET.load(ctx.appStorage, { voices: voices() })
    if (cached.paused !== was) {
      // Pause all changed (here, on the settings page or in another window): the panel's header follows.
      setHeader()
      pushPanel()
    }
    return cached
  }
  const state = () => {
    if (!runtime) return null
    try {
      return runtime.state()
    } catch (e) {
      return { phase: 'error', error: why(e), voices: { en: false, ru: false } }
    }
  }
  const ready = () => {
    const st = state()
    return !serverMode && !!st && st.phase === 'ready' && !!st.voices && st.voices.en === true
  }

  if (ctx.cli && typeof ctx.cli.register === 'function') {
    keep(
      ctx.cli.register('speak', async (argv) => {
        const p = CLI.parse(argv)
        if (p.error) return { stderr: p.error + '\n', code: 2 }
        if (p.cmd === 'help') return { stdout: CLI.HELP }
        if (serverMode) return { stdout: p.json ? CLI.statusJson({ serverMode: true }) : CLI.statusText({ serverMode: true }) }
        if (p.cmd === 'stop') {
          await stopAll()
          return { stdout: 'Stopped what was playing or waiting to be said.\n' }
        }
        const s = await fresh()
        const facts = { st: state() || { phase: 'error', error: NO_RUNTIME }, s, last, onTabs: replies.onCount(), testMode: testMode() }
        return { stdout: p.json ? CLI.statusJson(facts) : CLI.statusText(facts) }
      })
    )
  }

  // ---- the settings page ----

  async function inboxGroups() {
    if (!ctx.services || typeof ctx.services.use !== 'function') return null
    try {
      const inbox = ctx.services.use('inbox')
      const groups = await Promise.race([
        Promise.resolve().then(() => inbox.groups()),
        new Promise((resolve) => {
          const t = setTimeout(() => resolve(null), GROUPS_TIMEOUT_MS)
          if (t.unref) t.unref()
        }),
      ])
      if (!Array.isArray(groups)) return null
      return groups
        .filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string')
        .slice(0, 32)
        .map((g) => ({ id: g.id.slice(0, 64), name: g.name.slice(0, 60) }))
    } catch {
      return null
    }
  }

  let groupsCache = null
  // The page's language list: code, name and whether it has its own install (the page keeps no copy).
  const LANGUAGES = LANG.LANGUAGES.map((l) => ({ code: l.code, name: l.name, ownInstall: LANG.ownInstall(l.code) }))
  async function stateMessage({ withGroups = false } = {}) {
    if (withGroups) groupsCache = await inboxGroups()
    return {
      type: 'state',
      languages: LANGUAGES,
      serverMode,
      testMode: testMode(),
      settings: await fresh(),
      runtime: state(),
      voices: voices(),
      groups: groupsCache,
      tabsOn: replies.onCount(),
      models: MODELS,
      efforts: EFFORTS,
      speed: SET.SPEED,
      lead: SET.LEAD,
      lastError: last.error,
      replies: typeof (ctx.sessions && ctx.sessions.onReply) === 'function',
    }
  }

  let pushing = null
  function pushState() {
    if (!pages.size || pushing) return
    pushing = stateMessage()
      .then((m) => {
        for (const p of pages) p.post(m)
      })
      .catch((e) => log.warn('speak: settings page: ' + why(e)))
      .finally(() => {
        pushing = null
      })
  }

  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

  async function onPageMessage(page, m) {
    const refuse = (reason) => page.post({ type: 'refused', reason: cut(reason, MAX_ERROR) })
    if (!isObject(m) || typeof m.type !== 'string') return refuse('not a message')
    if (m.type === 'ready') return page.post(await stateMessage({ withGroups: true }))
    if (serverMode) return refuse(DESKTOP_ONLY)
    if (!runtime) return refuse(NO_RUNTIME)
    switch (m.type) {
      case 'save': {
        const before = await fresh()
        const c = SET.check(m.settings, { voices: voices() })
        if (!c.ok) return refuse(c.reason)
        // A language with its own install (Russian) may be picked before it is installed: its row then offers
        // Install, and until then the original text is spoken.
        await SET.save(ctx.appStorage, c.value)
        cached = c.value
        if (c.value.paused && !before.paused) await stopAll()
        page.post({ type: 'saved' })
        return pushState()
      }
      case 'play': {
        const lang = m.lang
        if (!LANG.CODES.includes(lang)) return refuse('unknown language')
        const list = voices()[lang]
        if (typeof m.voice !== 'string' || !list.some((v) => v && v.id === m.voice)) return refuse('unknown voice')
        if (typeof m.speed !== 'number' || !(m.speed >= SET.SPEED.min - 1e-9 && m.speed <= SET.SPEED.max + 1e-9)) return refuse('bad speed')
        const st = state()
        // The Kokoro languages come with the English install; one with its own install (Russian) needs that too.
        if (!ready()) return refuse('Install the voices first')
        if (LANG.ownInstall(lang) && !(st.voices && st.voices[lang])) return refuse('Install the ' + LANG.nameOf(lang) + ' voices first')
        const res = await Promise.resolve(runtime.sample({ lang, voice: m.voice, speed: m.speed }))
        return page.post({ type: 'played', lang, result: res && typeof res.result === 'string' ? res.result : 'played' })
      }
      case 'stopSample':
        // The sample only: what other windows queued (replies, announcements) goes on.
        runtime.stop({ kind: 'sample' })
        return undefined
      case 'install': {
        if (typeof m.russian !== 'boolean') return refuse('install needs { russian: true | false }')
        Promise.resolve(runtime.install({ russian: m.russian })).catch((e) => fail('install: ' + why(e)))
        return pushState()
      }
      case 'cancel':
        Promise.resolve(runtime.cancel()).catch((e) => fail('cancel: ' + why(e)))
        return pushState()
      case 'remove':
        await stopAll()
        Promise.resolve(runtime.remove()).catch((e) => fail('remove: ' + why(e)))
        return pushState()
      default:
        return refuse('unknown message: ' + m.type.slice(0, 40))
    }
  }

  if (ctx.settingsPage && typeof ctx.settingsPage.onOpen === 'function') {
    try {
      keep(
        ctx.settingsPage.onOpen((page) => {
          if (page.scope !== 'app') {
            page.post({ type: 'fatal', reason: "Speak's settings are app-wide: Settings › Plugins › Speak." })
            return
          }
          pages.add(page)
          page.onClose(() => pages.delete(page))
          page.onMessage((m) => {
            onPageMessage(page, m).catch((e) => page.post({ type: 'refused', reason: cut(why(e), MAX_ERROR) }))
          })
        })
      )
    } catch (e) {
      log.warn('speak: settings page: ' + why(e))
    }
  }

  // ---- the Recent panel (registered before the server-mode return: there it says why it is empty) ----

  /** The playing item for the card: the playing event joined with the runtime's list (it may play from another window). */
  function nowView() {
    if (!nowPlaying) return null
    const it = recentList.find((x) => x.id === nowPlaying.id)
    return { ...nowPlaying, kind: it ? it.kind : null, label: it ? it.label : '', text: it ? it.text : '', lang: it ? it.lang : null }
  }

  /** What the panel shows besides the list and the card; install progress in whole percent. */
  function panelStatusKey() {
    const st = serverMode ? null : state()
    const i = st && st.phase === 'installing' && st.installing
    const pct = i && Number.isFinite(i.done) && Number.isFinite(i.total) && i.total > 0 ? Math.round((100 * i.done) / i.total) : null
    return JSON.stringify([ready(), unavailableReason(st), i ? [i.lang, i.step, pct] : null, !!runtime && typeof runtime.repeat === 'function'])
  }

  /** 'open' or 'closed' for a reply's tab when this app can go to it; null for an announcement or an older app. */
  function tabStateOf(tabId) {
    if (!hasFocus || serverMode || typeof tabId !== 'string') return null
    return closedTabs.has(tabId) || (openTabs && !openTabs.has(tabId)) ? 'closed' : 'open'
  }
  const withTab = (x) => (x ? { ...x, tab: tabStateOf(x.tabId) } : x)

  function panelMessage() {
    const st = serverMode ? null : state()
    const now = withTab(nowView())
    lastPanelKey = panelStatusKey()
    return {
      type: 'state',
      serverMode,
      testMode: testMode(),
      ready: ready(),
      unavailable: serverMode ? DESKTOP_ONLY : ready() ? null : unavailableReason(st),
      installing: st && st.phase === 'installing' && st.installing ? st.installing : null,
      paused: cached.paused === true,
      repeat: !!runtime && typeof runtime.repeat === 'function',
      now,
      recent: recentList.map(withTab),
      lastError: last.error,
    }
  }

  /** Progress of what is playing: the card only, not the 20 texts again. */
  function pushNow() {
    if (!hasPanels) return
    try {
      ctx.panels.post(PANEL, { type: 'now', now: withTab(nowView()) })
    } catch (e) {
      log.warn('speak: panel: ' + why(e))
    }
  }

  function pushPanel() {
    if (!hasPanels) return
    try {
      ctx.panels.post(PANEL, panelMessage())
    } catch (e) {
      log.warn('speak: panel: ' + why(e))
    }
  }

  /** Pause all in the panel's title bar; its icon says which way a click goes. */
  function setHeader() {
    if (!hasPanels || serverMode || typeof ctx.panels.header !== 'function') return
    const paused = cached.paused === true
    if (paused === headerPaused) return
    headerPaused = paused
    try {
      ctx.panels.header(
        PANEL,
        paused
          ? { meta: 'paused', actions: [{ id: 'pause', icon: 'icons/play.svg', title: 'Resume (Pause all is on)' }] }
          : { actions: [{ id: 'pause', icon: 'icons/pause.svg', title: 'Pause all' }] }
      )
    } catch (e) {
      log.warn('speak: panel header: ' + why(e))
    }
  }

  async function togglePause() {
    const s = await fresh()
    const next = { ...s, paused: !s.paused }
    await SET.save(ctx.appStorage, next)
    cached = next
    if (next.paused) await stopAll()
    setHeader()
    pushPanel()
    pushState()
  }

  /**
   * Repeat and Stop name an item by id; only an id the runtime listed (or is playing) goes on, never one from a
   * list the page holds. Repeat plays even while paused: Pause all stops what Speak says by itself, and a Repeat
   * is the person asking.
   */
  /**
   * Speak is the owner's: what it says is every project's replies and mail, on the owner's speakers. It declares
   * nothing that shows it to guests, and a view whose access is not the owner's still gets nothing and moves nothing.
   */
  const isOwner = (from) => !!from && from.access === 'owner'

  async function onPanelMessage(m, from) {
    if (!isOwner(from)) return undefined
    const to = from && typeof from.view === 'string' ? { view: from.view } : undefined
    const answer = (msg) => {
      try {
        ctx.panels.post(PANEL, msg, to)
      } catch (e) {
        log.warn('speak: panel: ' + why(e))
      }
    }
    const refuse = (reason) => answer({ type: 'refused', reason: cut(reason, MAX_ERROR) })
    if (!isObject(m) || typeof m.type !== 'string') return refuse('not a message')
    if (m.type === 'ready') {
      await fresh().catch(() => {})
      setHeader()
      return answer(panelMessage())
    }
    if (serverMode) return refuse(DESKTOP_ONLY)
    if (!runtime) return refuse(NO_RUNTIME)
    if (m.type === 'repeat') {
      if (typeof runtime.repeat !== 'function') return refuse('This copy of the voice runtime cannot repeat; update Speak.')
      const id = REC.knownId(m, recentList, null)
      if (!id) return refuse('That item is no longer in the list.')
      if (!ready()) return refuse(unavailableReason(state()) || 'The voices are not ready')
      const res = await Promise.resolve(runtime.repeat(id))
      noteResult('repeat', res)
      return answer({ type: 'repeated', id, result: res && typeof res.result === 'string' ? res.result : 'played' })
    }
    if (m.type === 'goto') {
      // The tab is the one the runtime recorded for that item, never a tab id from the page. Going there does not
      // stop the reading: the person's next prompt in that tab does.
      if (!hasFocus) return refuse('This app cannot go to a tab; update cc-cockpit.')
      const id = REC.knownId(m, recentList, nowPlaying)
      if (!id) return refuse('That item is no longer in the list.')
      const it = recentList.find((x) => x.id === id)
      const tabId = (it && it.tabId) || (nowPlaying && nowPlaying.id === id ? nowPlaying.tabId : undefined)
      if (typeof tabId !== 'string') return refuse('That item has no tab.')
      let ok = false
      try {
        ok = (await ctx.sessions.focus(tabId)) === true
      } catch (e) {
        return refuse('Go to tab: ' + why(e))
      }
      if (!ok) {
        closedTabs.add(tabId)
        pushPanel()
        return refuse('This tab is closed.')
      }
      return undefined
    }
    if (m.type === 'stop') {
      const id = REC.knownId(m, recentList, nowPlaying)
      if (!id) return refuse('That item is no longer in the list.')
      runtime.stop({ id })
      return undefined
    }
    return refuse('unknown message: ' + m.type.slice(0, 40))
  }

  if (hasPanels) {
    try {
      keep(
        ctx.panels.onMessage(PANEL, (m, from) => {
          onPanelMessage(m, from).catch((e) => fail('panel: ' + why(e)))
        })
      )
      if (typeof ctx.panels.onAction === 'function') {
        keep(
          ctx.panels.onAction(PANEL, (id, from) => {
            if (serverMode || id !== 'pause' || !isOwner(from)) return
            togglePause().catch((e) => fail('pause: ' + why(e)))
          })
        )
      }
    } catch (e) {
      log.warn('speak: panel: ' + why(e))
    }
  }

  if (serverMode) {
    log.info('speak: server mode, nothing starts (the speakers would be the server\'s)')
    return { dispose, state, replies, last }
  }

  // ---- the runtime ----

  let lastReason
  function updateUnavailable(st) {
    if (!hasToggles || typeof ctx.tabToggles.setUnavailable !== 'function') return
    const reason = unavailableReason(st)
    if (reason === lastReason) return
    lastReason = reason
    try {
      ctx.tabToggles.setUnavailable(TOGGLE, reason)
    } catch (e) {
      log.warn('speak: setUnavailable: ' + why(e))
    }
  }

  function onState(st) {
    updateUnavailable(st)
    pushState()
    // Nothing plays once the voices or the worker are gone: no playing: false may come for the item on the card.
    // (A worker that died goes to 'starting' while the runtime restarts it, so anything but 'up' clears the card.)
    if (nowPlaying && (!st || st.phase !== 'ready' || (typeof st.worker === 'string' && st.worker !== 'up'))) {
      nowPlaying = null
      pushNow()
    }
    // Install progress comes often: the panel gets the state only when what it shows changed.
    const key = panelStatusKey()
    if (key !== lastPanelKey) pushPanel()
  }

  function onRecent(list) {
    recentList = REC.items(list)
    pushPanel()
  }

  function onPlaying(e) {
    // The panel's card shows what plays in any window; only this window's tabs get a pulse.
    const p = REC.playing(e)
    if (p) {
      if (p.playing) nowPlaying = p
      else if (nowPlaying && nowPlaying.id === p.id) nowPlaying = null
      pushNow()
    }
    if (!e || typeof e.tabId !== 'string' || !replies.own(e.tabId)) return
    if (!hasToggles || typeof ctx.tabToggles.setBusy !== 'function') return
    try {
      ctx.tabToggles.setBusy(e.tabId, TOGGLE, e.playing === true)
    } catch (err) {
      log.warn('speak: setBusy: ' + why(err))
    }
  }

  const createRuntime = deps.createRuntime || (optional('./lib/runtime') || {}).createRuntime
  if (typeof createRuntime === 'function') {
    try {
      runtime = createRuntime(ctx, { onState, onPlaying, onRecent })
    } catch (e) {
      fail('runtime: ' + why(e))
    }
  } else {
    fail(NO_RUNTIME)
  }
  updateUnavailable(state())
  {
    // A window opened mid-item: the runtime's state names what is playing, so the card shows it before the next event.
    const st = state()
    const p = st && st.playing ? REC.playing({ ...st.playing, playing: true }) : null
    if (p && !nowPlaying) nowPlaying = p
  }
  if (runtime && typeof runtime.recent === 'function') {
    // The list as it is now (another window may have said things already); a newer onRecent wins.
    Promise.resolve()
      .then(() => runtime.recent())
      .then((list) => {
        if (!recentList.length) onRecent(list)
      })
      .catch((e) => log.warn('speak: recent: ' + why(e)))
  }
  setHeader()

  // ---- what is said ----

  const spawn = deps.spawn || (ctx.processes && typeof ctx.processes.spawn === 'function' ? (argv, o) => ctx.processes.spawn(argv, o) : null)
  const translator = spawn ? createTranslator({ spawn, cwd: ctx.appDataDir, ...(deps.translatorOptions || {}) }) : null

  /** Work started at startedAt may still be said: not paused, and no stop (any window) since it started. */
  async function stillWanted(startedAt) {
    const s = await fresh()
    if (s.paused) return false
    let stoppedAt = 0
    try {
      const v = await ctx.appStorage.get(STOPPED_KEY)
      if (typeof v === 'number') stoppedAt = v
    } catch {
      // unreadable: no stop known
    }
    return stoppedAt < startedAt
  }

  /**
   * What the settings ask for markdown (a reply) or a sentence (an announcement): { en } to say it in English, or
   * { en, to, source } to translate source into to (en is then the fallback); null when there is nothing to say.
   * A translation that cannot run says why in the status, and English is said.
   */
  function planFor(markdown, s, { truncated = false } = {}) {
    const english = limitSpeech(toSpeech(markdown), { truncated }).text
    if (!english.trim()) return null
    const en = { text: english, lang: 'en', voice: s.voices.en }
    const to = s.translate.to
    if (to === 'off' || !LANG.CODES.includes(to)) return { en }
    const st = state()
    if (LANG.ownInstall(to) && !(st && st.voices && st.voices[to])) {
      fail('translation: the ' + LANG.nameOf(to) + ' voices are not installed; spoke the original text')
      return { en }
    }
    if (!translator) {
      fail('translation: this app cannot run claude for a plugin (no ctx.processes); spoke the original text')
      return { en }
    }
    return { en, to, source: limitSpeech(toSpeech(markdown, { keepRussian: true }), { truncated }).text }
  }

  // One line at the start and one at the end of each translation (ccc plugin logs bronos.speak): the kind, the model,
  // the length, the time and, for a reply, the time to its first sentence; never the text. A Repeat replays what was
  // said and translates nothing.
  let translations = 0
  function logStart(kind, s, source) {
    const n = ++translations
    log.info(`speak: translation #${n} start: ${kind}, ${s.translate.model}/${s.translate.effort}, ${source.length} chars`)
    return n
  }

  /**
   * An announcement's text, in the language the settings ask for: { text, lang, voice } or null (nothing to say, or
   * cancelled). One sentence: translated whole, then said. A failed translation speaks English and says why.
   */
  async function prepare(markdown, s, signal, { kind, startedAt = Date.now() }) {
    const p = planFor(markdown, s)
    if (!p || !p.to) return p && p.en
    const n = logStart(kind, s, p.source)
    const t0 = Date.now()
    const gate = () => stillWanted(startedAt) // another window's stop, read before each spawn
    const r = await translator.translate(p.source, { to: p.to, model: s.translate.model, effort: s.translate.effort, signal, gate })
    const result = r.ok ? 'ok' : r.reason === 'cancelled' || (signal && signal.aborted) ? 'cancelled' : 'failed'
    log.info(`speak: translation #${n} end: ${result}, ${Date.now() - t0} ms`)
    if (r.ok) return { text: r.text, lang: p.to, voice: s.voices[p.to] }
    if (r.reason === 'cancelled' || (signal && signal.aborted)) return null
    fail('translation: ' + r.reason + '; spoke the original text')
    return p.en
  }

  async function onReply(r) {
    try {
      if (!r || typeof r !== 'object' || r.toggle !== TOGGLE || typeof r.tabId !== 'string' || typeof r.text !== 'string') return
      const t = replies.begin(r.tabId)
      const startedAt = Date.now()
      const s = await fresh()
      if (!replies.current(r.tabId, t.gen)) return
      if (s.paused || !ready() || !runtime) return replies.settle(r.tabId, t.gen)
      const p = planFor(r.text, s, { truncated: r.truncated === true })
      if (!p) return
      const base = {
        kind: 'reply',
        label: REC.labelFor({ kind: 'reply', project: projectNames.get(r.tabId) || project, tab: tabNames.get(r.tabId) }),
        tabId: r.tabId,
        stamp: t.stamp,
        speed: s.speed,
      }
      if (p.to) return await streamReply(r.tabId, t, s, p, base, startedAt)
      await sayWhole(r.tabId, t, p.en, base, startedAt)
    } catch (e) {
      fail('reply: ' + why(e))
    }
  }

  /** A reply said whole (English, or the English fallback of a translation), unless it went stale meanwhile. */
  async function sayWhole(tabId, t, plan, base, startedAt) {
    if (!(await stillWanted(startedAt)) || !replies.current(tabId, t.gen)) return
    replies.settle(tabId, t.gen)
    const res = await runtime.say({ ...base, id: crypto.randomUUID(), text: plan.text, lang: plan.lang, voice: plan.voice })
    noteResult('reply', res)
  }

  /**
   * A translated reply, said sentence by sentence as the translation is written: the first sentences start the item
   * at the worker (say with stream), later ones are appended to it, and it is ended once the translation is over.
   * Before its first sentence a failure (or no sentence within 30 s) speaks the English original, as a one-shot
   * translation did; after it, a failure or a stall stops the reading there (the item ends with what it has).
   * Everything that makes a reply stale aborts the run (its claude killed): t.signal, which a newer reply, the
   * tab's next turn, a stop or Pause all abort; and the item itself ending first (replaced, stopped, a Stop click).
   * The reply is settled only once the stream is over, so a turn start until then still kills the run.
   */
  async function streamReply(tabId, t, s, p, base, startedAt) {
    if (t.signal.aborted) return
    const id = crypto.randomUUID()
    const run = new AbortController()
    const onStale = () => run.abort()
    t.signal.addEventListener('abort', onStale, { once: true })
    let said = null // runtime.say's promise, once the item started
    let over = false // the worker answered the item (played, replaced, stopped): nothing of it is left to stop
    let job = null
    // Hand-overs one at a time, in order: the first awaits stillWanted and starts the item, and an append must never
    // overtake it.
    let chain = Promise.resolve()
    const deliver = async (text) => {
      if (run.signal.aborted) return
      if (said) {
        if (replies.current(tabId, t.gen)) runtime.append(id, text)
        return
      }
      if (!replies.current(tabId, t.gen) || !(await stillWanted(startedAt)) || !replies.current(tabId, t.gen) || run.signal.aborted) {
        return run.abort()
      }
      // The worker says when the voice has said all it got and waits: the reply's stall counts only then.
      const onStarved = (on) => job && job.starved(on)
      said = Promise.resolve(runtime.say({ ...base, id, text, lang: p.to, voice: s.voices[p.to], stream: true }, { onStarved }))
      if (job) job.spoken() // the first-speech clock ran through the stop check above; it stops at the say
      said.then(
        (res) => {
          over = true
          noteResult('reply', res)
          run.abort() // the item is over (said, replaced, stopped): nothing more of it is wanted
        },
        (e) => fail('reply: ' + why(e))
      )
    }
    const n = logStart('reply', s, p.source)
    const t0 = Date.now()
    let r
    let stale = false // the reply went stale before its translation ended (read before this function aborts run itself)
    try {
      // In pieces translated side by side, handed over in order (lib/pieces.js); one --help check for all of them.
      job = translateReply(translator, p.source, {
        to: p.to,
        model: s.translate.model,
        effort: s.translate.effort,
        signal: run.signal,
        onText: (text) => {
          chain = chain.then(() => deliver(text)).catch((e) => fail('reply: ' + why(e)))
        },
        // What the reminder left in Latin letters or digits, said as words before the voice gets it (Russian).
        fix: translator.canFix(p.to) ? (kept, o) => translator.fixWords(kept, o) : undefined,
        // Read before each claude spawn: a Stop or Pause all in another window reaches this one only by the stamp.
        gate: async () => replies.current(tabId, t.gen) && (await stillWanted(startedAt)),
        confirmSpeech: true,
        ...(deps.pieceOptions || {}),
      })
      r = await job.done
      stale = run.signal.aborted
      // Failed with nothing said (the first-speech bound among the reasons): a hand-over still in its stop check must
      // not start the item after the English original.
      if (!r.ok && !said) run.abort()
      await chain
    } finally {
      t.signal.removeEventListener('abort', onStale)
    }
    const cancelled = !r.ok && (r.reason === 'cancelled' || stale)
    // Counts and times only, never the text. first sentence: to the first text handed to the voice.
    const first = r.firstMs === null ? 'none' : `${r.firstMs} ms`
    const pieces = `${r.pieces} piece${r.pieces === 1 ? '' : 's'}`
    const fixes = r.fixes ? `, ${r.fixes} word map${r.fixes === 1 ? '' : 's'}${r.unfixed ? ` (${r.unfixed} failed)` : ''}` : ''
    log.info(`speak: translation #${n} end: ${r.ok ? 'ok' : cancelled ? 'cancelled' : 'failed'}, ${Date.now() - t0} ms, ${pieces}, first sentence ${first}${fixes}`)
    if (said) {
      // A stale reply (a newer one, the tab's turn, a stop) is stopped where it is: ending it would have the worker
      // say all it got so far, the voice going on about the old reply. A finished or failed one ends with what it has.
      // Only while the worker still has it: a Repeat plays under the same id (it replaced this one), and a stop by id
      // after this one's end would stop the replay.
      if (cancelled) {
        if (!over) runtime.stop({ id })
      } else runtime.end(id)
      replies.settle(tabId, t.gen)
      if (!r.ok && !cancelled) fail('translation: ' + r.reason + '; stopped reading there')
      return
    }
    // Nothing said yet: either the reply went stale (nothing is said) or the translation failed (English is).
    if (r.ok || cancelled) return
    fail('translation: ' + r.reason + '; spoke the original text')
    await sayWhole(tabId, t, p.en, base, startedAt)
  }

  function sayAnnouncement(a) {
    void (async () => {
      const ac = new AbortController()
      pendingAnnouncements.add(ac)
      try {
        if (!a || typeof a !== 'object' || !ANNOUNCED.includes(a.kind)) return
        if (typeof a.key !== 'string' || !a.key || typeof a.text !== 'string') return
        // Autopilot's names the tab it opened (Go to tab on its row); the others have none.
        const tabId = a.kind === 'autopilot' && typeof a.tabId === 'string' && a.tabId.length > 0 && a.tabId.length <= 100 ? a.tabId : undefined
        if (a.kind === 'autopilot' && !tabId) return
        const startedAt = Date.now()
        const s = await fresh()
        if (s.paused || !ready() || !runtime) return
        const plan = await prepare(a.text, s, ac.signal, { kind: a.kind, startedAt })
        if (!plan || ac.signal.aborted || !(await stillWanted(startedAt)) || ac.signal.aborted) return
        const res = await runtime.say({
          id: crypto.randomUUID(),
          key: a.key,
          kind: a.kind,
          label: REC.labelFor({ kind: a.kind, text: a.text }),
          ...(tabId ? { tabId } : {}),
          text: plan.text,
          lang: plan.lang,
          voice: plan.voice,
          speed: s.speed,
        })
        noteResult(a.kind, res)
      } catch (e) {
        fail(a && a.kind ? a.kind + ': ' + why(e) : why(e))
      } finally {
        pendingAnnouncements.delete(ac)
      }
    })()
  }

  /** Pause all, ccc speak stop, Remove: everything stops, here and (through the worker and the stamp) everywhere. */
  async function stopAll() {
    replies.cancelAll()
    for (const ac of pendingAnnouncements) ac.abort()
    try {
      await ctx.appStorage.set(STOPPED_KEY, Date.now())
    } catch (e) {
      log.warn('speak: stop stamp: ' + why(e))
    }
    if (runtime) {
      try {
        runtime.stop({})
      } catch (e) {
        fail('stop: ' + why(e))
      }
    }
  }

  function stopTab(tabId) {
    replies.cancel(tabId)
    if (!runtime) return
    try {
      runtime.stop({ tabId })
    } catch (e) {
      fail('stop: ' + why(e))
    }
  }

  let lastCount = -1
  function onSessions(list) {
    try {
      for (const tabId of replies.sessions(list)) stopTab(tabId)
      if (Array.isArray(list)) {
        tabNames.clear()
        for (const s of list) if (s && typeof s.tabId === 'string') tabNames.set(s.tabId, REC.tabName(s))
      }
      const n = replies.onCount()
      if (n !== lastCount) {
        lastCount = n
        pushState()
      }
    } catch (e) {
      fail('sessions: ' + why(e))
    }
  }

  if (ctx.sessions && typeof ctx.sessions.onReply === 'function') {
    keep(ctx.sessions.onReply((r) => void onReply(r)))
  } else {
    log.warn('speak: this app has no ctx.sessions.onReply: replies are not read (update cc-cockpit)')
  }
  if (ctx.sessions && typeof ctx.sessions.onChange === 'function') keep(ctx.sessions.onChange(onSessions))

  /** Every window's Claude tabs (summaries): the panel greys out Go to tab for a reply whose tab is gone. */
  function onAllSessions(list) {
    if (!Array.isArray(list)) return
    const next = new Set(list.filter((s) => s && typeof s.tabId === 'string').map((s) => s.tabId))
    projectNames.clear()
    for (const s of list) {
      if (s && typeof s.tabId === 'string' && s.project && typeof s.project.name === 'string' && s.project.name.trim()) projectNames.set(s.tabId, s.project.name)
    }
    const changed = !openTabs || next.size !== openTabs.size || [...next].some((t) => !openTabs.has(t))
    openTabs = next
    if (changed) pushPanel()
  }
  // An app with focus() also answers the all-windows scope (an older one ignored the option); the manifest
  // declares that access.
  if (hasFocus && typeof ctx.sessions.onChange === 'function' && typeof ctx.sessions.list === 'function') {
    try {
      keep(ctx.sessions.onChange(onAllSessions, { scope: 'all' }))
    } catch (e) {
      log.warn("speak: every window's tabs: " + why(e))
    }
    Promise.resolve()
      .then(() => ctx.sessions.list({ scope: 'all' }))
      .then(onAllSessions)
      .catch((e) => log.warn("speak: every window's tabs: " + why(e)))
  }
  if (ctx.sessions && typeof ctx.sessions.list === 'function') {
    Promise.resolve()
      .then(() => ctx.sessions.list())
      .then(onSessions)
      .catch((e) => log.warn('speak: sessions: ' + why(e)))
  }
  if (hasToggles && typeof ctx.tabToggles.onMarkerClick === 'function') {
    keep(
      ctx.tabToggles.onMarkerClick((e) => {
        if (e && e.toggleId === TOGGLE && typeof e.tabId === 'string') stopTab(e.tabId)
      })
    )
  }

  // The announcer's settings() is synchronous, so it reads the copy kept fresh here.
  const poll = setInterval(() => void fresh().catch(() => {}), SETTINGS_POLL_MS)
  if (poll.unref) poll.unref()
  timers.push(poll)
  void fresh().catch(() => {})

  const createAnnouncer = deps.createAnnouncer || (optional('./lib/announce') || {}).createAnnouncer
  if (typeof createAnnouncer === 'function') {
    try {
      announcer = createAnnouncer(ctx, { settings: () => SET.announcerView(cached), ready: () => ready() && !cached.paused, say: sayAnnouncement })
    } catch (e) {
      fail('announcements: ' + why(e))
    }
  } else {
    log.warn('speak: lib/announce.js is missing: Inbox and Calendar are not announced')
  }

  function dispose() {
    for (const t of timers) clearInterval(t)
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch {
        // the app drops listeners when the plugin stops anyway
      }
    }
    replies.cancelAll()
    for (const ac of pendingAnnouncements) ac.abort()
    if (announcer && typeof announcer.dispose === 'function') {
      try {
        announcer.dispose()
      } catch {
        // stopping
      }
    }
    if (runtime && typeof runtime.close === 'function') {
      try {
        runtime.close()
      } catch {
        // stopping
      }
    }
    pages.clear()
  }

  return { dispose, state, replies, last, onReply, onSessions, sayAnnouncement, stopAll, fresh }
}

let speak = null
exports.activate = (ctx) => {
  speak = createSpeak(ctx)
}
exports.deactivate = () => {
  if (speak) speak.dispose()
  speak = null
}
exports.createSpeak = createSpeak
exports.unavailableReason = unavailableReason
