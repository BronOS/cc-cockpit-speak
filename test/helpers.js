'use strict'
// Shared by the runtime's tests: temp folders, a ctx.processes like the host's, an app-wide store shared by "windows",
// a Python for the real worker (fake voice, no sound), and waits that give up within seconds.

const assert = require('node:assert/strict')
const cp = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dirs = []
const disposers = []

/** A temp folder under /tmp when there is one (a short path keeps the socket inside it). */
function tmp(prefix = 'speak-') {
  const base = fs.existsSync('/tmp') ? fs.realpathSync('/tmp') : os.tmpdir()
  const d = fs.mkdtempSync(path.join(base, prefix))
  dirs.push(d)
  return d
}

async function cleanup() {
  for (const fn of disposers.splice(0)) {
    try {
      await fn()
    } catch {}
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
}

function onCleanup(fn) {
  disposers.push(fn)
}

/** ctx.processes as the host has it: argv, own process group, byte stdio, group kill; spawned[] for the tests. */
function fakeProcesses() {
  const spawned = []
  const live = new Set()
  const api = {
    spawned,
    spawn(argv, opts = {}) {
      const child = cp.spawn(argv[0], argv.slice(1), { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true, env: process.env })
      child.on('error', () => {})
      if (child.pid === undefined) throw new Error(`processes: cannot run ${argv[0]}`)
      live.add(child)
      const exits = []
      let exit = null
      child.on('close', (code, signal) => {
        live.delete(child)
        exit = { code, signal }
        for (const fn of exits.splice(0)) fn(exit)
      })
      child.stdin.on('error', () => {})
      const kill = () => {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {}
        }
      }
      const handle = {
        pid: child.pid,
        argv,
        opts,
        write: (b) => child.stdin.write(b),
        end: () => child.stdin.end(),
        onData: (fn) => (child.stdout.on('data', fn), () => {}),
        onStderr: (fn) => (child.stderr.on('data', fn), () => {}),
        onExit: (fn) => (exit ? queueMicrotask(() => fn(exit)) : exits.push(fn), () => {}),
        kill,
        get exited() {
          return exit !== null
        },
      }
      spawned.push(handle)
      return handle
    },
    killAll() {
      for (const c of live) {
        try {
          process.kill(-c.pid, 'SIGKILL')
        } catch {}
      }
    },
  }
  onCleanup(() => api.killAll())
  return api
}

/** ctx.appStorage as main keeps it: one store every window sees, each call async. */
function sharedStore() {
  const m = new Map()
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
  return {
    map: m,
    get: async (k) => clone(m.get(k)),
    set: async (k, v) => void m.set(k, clone(v)),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  }
}

function makeCtx({ appDataDir, store, processes }) {
  const logs = []
  return {
    appDataDir,
    appStorage: store,
    processes: processes || fakeProcesses(),
    log: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]) },
    logs,
  }
}

async function until(cond, what = 'condition', ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await cond()
    if (v) return v
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A python3.10+ on PATH for the real worker with its fake voice, or null (those tests skip). */
const PYTHON = (() => {
  for (const name of ['python3', 'python3.13', 'python3.12', 'python3.11', 'python3.10']) {
    try {
      const r = cp.spawnSync(name, ['-c', 'import sys; print(sys.version_info >= (3, 10))'], { encoding: 'utf8', timeout: 5000 })
      if (r.status === 0 && r.stdout.trim() === 'True') return name
    } catch {}
  }
  return null
})()

module.exports = { tmp, cleanup, onCleanup, fakeProcesses, sharedStore, makeCtx, until, sleep, PYTHON }
