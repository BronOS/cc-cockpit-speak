'use strict'
// QA (Verify, 005-speak): a worker that keeps dying early is restarted with a growing delay with two windows open too.
// Found in the real app (two project windows, a474ccf): killing each new worker at once gave new workers after 336,
// 310, 1812, 311, 934 and 2684 ms, while each host's own log said "next start in 1000 / 2000 / 4000 ms". The host that
// owned the dead worker backs off, but the other window's host sees "another window's worker went" and takes over at
// once (20-220 ms, runtime.js workerGone), so a crash loop runs about once a second whatever the backoff says. Same
// shape as runtime.test.js "a killed worker restarts with a growing delay", with two windows.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmp, cleanup, sharedStore, makeCtx, until, PYTHON } = require('./helpers')
const { createRuntime } = require('../lib/runtime')
const inst = require('../lib/install')
const pins = require('../lib/pins')

test.afterEach(cleanup)

const FACTS = pins.hostFacts()
const KEY = pins.platformOf(FACTS).key
const skip = !PYTHON || !KEY || KEY.startsWith('win32') ? 'needs python3.10+ and macOS or Linux' : false
const T = { backoffMin: 1000, backoffMax: 8000, earlyDeath: 60000, poll: 100, pollInstalling: 50, connectWait: 5000, lockedEvery: 30 }

test('two windows: a worker dying early again and again comes back after a growing delay', { skip, timeout: 30000 }, async () => {
  const appDataDir = tmp()
  const L = inst.layout(appDataDir, KEY)
  fs.mkdirSync(path.dirname(L.envPython), { recursive: true })
  fs.writeFileSync(L.envPython, '')
  fs.mkdirSync(L.models, { recursive: true })
  for (const f of pins.MODELS.en) fs.writeFileSync(path.join(L.models, f.name), '')
  fs.writeFileSync(L.marker('en'), JSON.stringify({ pins: pins.pinsId('en', KEY) }))
  const store = sharedStore()
  const wins = [0, 1].map(() => {
    const ctx = makeCtx({ appDataDir, store })
    const rt = createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--fake-voice', '0.01'], timings: T, playerExists: () => true })
    return { ctx, rt }
  })
  const live = () => wins.flatMap((w) => w.ctx.processes.spawned).filter((p) => !p.exited)
  const up = () => wins.some((w) => w.rt.state().worker === 'up')
  try {
    await until(up, 'up')
    await until(() => live().length === 1, 'one worker (the other spawn lost the lock)')
    const delays = []
    for (let i = 0; i < 3; i++) {
      const [worker] = live()
      worker.kill()
      const at = Date.now()
      await until(() => live().length === 1 && live()[0] !== worker && up(), `a new worker after kill ${i + 1}`, 20000)
      delays.push(Date.now() - at)
    }
    assert.ok(delays[0] >= 900 && delays[1] >= 1900 && delays[2] >= 3900, `delays ${delays} ms, expected about 1000, 2000, 4000`)
  } finally {
    wins.forEach((w) => w.rt.close())
  }
})

// QA (Verify round 4, 1702600): the app-wide backoff (run/starts.json, cd9c314) records a start only once the worker
// says "listening" (it took the lock). A worker that dies before that (a crash at import, a broken env, a bad argument)
// is never recorded, so the start gate sees no chain and each window falls back to its own timer: every backoff step
// starts one worker per window. Real app (two windows, each new worker SIGKILLed before it listened): starts in pairs
// about 100 ms apart, after 16, 32, 60 and 60 s (`qa/real/r7/evidence/q2-spawn.txt`); killed after it listened, the
// same app gave single starts after 1.05, 2.87, 4.04 and 8.04 s. Here the worker exits on an unknown argument
// (argparse, exit 2) before it listens. App-wide: both windows' first spawns, then one start at +1 s and +3 s: 4 in
// the first 6 s. Each window on its own timer: 2, then 2 at +1 s and 2 at +3 s: 6.
test('two windows: a worker dying before it listens is restarted once per backoff step, not once per window', { skip, timeout: 30000 }, async () => {
  const appDataDir = tmp()
  const L = inst.layout(appDataDir, KEY)
  fs.mkdirSync(path.dirname(L.envPython), { recursive: true })
  fs.writeFileSync(L.envPython, '')
  fs.mkdirSync(L.models, { recursive: true })
  for (const f of pins.MODELS.en) fs.writeFileSync(path.join(L.models, f.name), '')
  fs.writeFileSync(L.marker('en'), JSON.stringify({ pins: pins.pinsId('en', KEY) }))
  const store = sharedStore()
  const wins = [0, 1].map(() => {
    const ctx = makeCtx({ appDataDir, store })
    const rt = createRuntime(ctx, {}, { facts: FACTS, python: PYTHON, workerArgs: ['--qa-dies-before-it-listens'], timings: T, playerExists: () => true })
    return { ctx, rt }
  })
  const spawns = () => wins.reduce((n, w) => n + w.ctx.processes.spawned.length, 0)
  try {
    await until(() => spawns() >= 1, 'a first spawn')
    const t0 = Date.now()
    await new Promise((r) => setTimeout(r, 6000 - (Date.now() - t0)))
    const n = spawns()
    assert.ok(n <= 4, `${n} worker starts in the first 6 s with two windows, expected at most 4 (2, then one at +1 s and one at +3 s)`)
  } finally {
    wins.forEach((w) => w.rt.close())
  }
})
