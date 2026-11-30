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
