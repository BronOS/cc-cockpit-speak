'use strict'
// Per-tab reply state for this window's host: which tabs are this window's, which have Speak switched on, and a
// generation per tab so a reply that went stale while it was cleaned or translated is never said.
//
// A reply goes stale when, before its say, the same tab got a newer reply, a turn started there (the person's next
// prompt, a room message or a plugin's text: any turn start stops that tab's reading), the person switched Speak
// off there, clicked the tab's speaker mark, the tab closed, or ccc speak stop / Pause all ran. Each of those bumps
// the tab's generation and aborts its pending translation (the claude run is killed).
//
// A turn start is seen in the sessions list as a status that goes into working or needs-permission from anything
// else (permission to working, and back, is the same turn going on). needs-permission counts too because the list
// is throttled: a turn that asked for a permission at once can go from waiting straight to needs-permission. The app sends that list throttled and builds
// each one when it sends it, so a list that still says working can arrive after the reply of that turn; a reply
// is therefore only stopped by a transition seen after it, never by the state it arrived in.

const TOGGLE = 'speak'

function createReplies({ now = Date.now } = {}) {
  /** tabId -> { status, on, gen, ac } */
  const tabs = new Map()
  let gens = 0

  const entry = (tabId) => {
    let e = tabs.get(tabId)
    if (!e) {
      e = { status: undefined, on: undefined, gen: 0, ac: null }
      tabs.set(tabId, e)
    }
    return e
  }

  function cancel(tabId) {
    const e = tabs.get(tabId)
    if (!e) return
    e.gen = ++gens
    if (e.ac) e.ac.abort()
    e.ac = null
  }

  return {
    /** A reply arrived for tabId: a new generation, the previous pending one aborted. */
    begin(tabId) {
      cancel(tabId)
      const e = entry(tabId)
      e.gen = ++gens
      e.ac = new AbortController()
      return { gen: e.gen, stamp: now(), signal: e.ac.signal }
    },
    /** True while gen is still the tab's newest and nothing stopped it. */
    current(tabId, gen) {
      const e = tabs.get(tabId)
      return !!e && e.gen === gen && !!e.ac && !e.ac.signal.aborted
    },
    /** The reply of gen was handed over (said or given up): its translation can no longer be aborted. */
    settle(tabId, gen) {
      const e = tabs.get(tabId)
      if (e && e.gen === gen) e.ac = null
    },
    cancel,
    cancelAll() {
      for (const id of tabs.keys()) cancel(id)
    },
    /**
     * This window's sessions list (SessionInfo[]): returns the tab ids whose reading must stop (a turn start,
     * Speak switched off, the tab gone). toggles absent (an older app): the switch is not read from it.
     */
    sessions(list) {
      const stop = []
      const seen = new Set()
      for (const s of Array.isArray(list) ? list : []) {
        if (!s || typeof s.tabId !== 'string') continue
        seen.add(s.tabId)
        const e = entry(s.tabId)
        const prev = e.status
        const busy = (x) => x === 'working' || x === 'needs-permission'
        if (busy(s.status) && prev !== undefined && !busy(prev)) stop.push(s.tabId)
        e.status = s.status
        if (Array.isArray(s.toggles)) {
          const on = s.toggles.includes(TOGGLE)
          if (e.on === true && !on && !stop.includes(s.tabId)) stop.push(s.tabId)
          e.on = on
        }
      }
      for (const id of [...tabs.keys()]) {
        if (!seen.has(id)) {
          cancel(id)
          tabs.delete(id)
          stop.push(id)
        }
      }
      for (const id of stop) cancel(id)
      return stop
    },
    /** A tab of this window (as of the last sessions list). */
    own(tabId) {
      const e = tabs.get(tabId)
      return !!e && e.status !== undefined
    },
    /** How many of this window's tabs have Speak switched on. */
    onCount() {
      let n = 0
      for (const e of tabs.values()) if (e.on === true) n++
      return n
    },
  }
}

module.exports = { createReplies, TOGGLE }
