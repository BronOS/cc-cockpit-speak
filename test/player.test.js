'use strict'
// Finding the system player per OS, and the argv the worker runs (with "{file}" for the wav it wrote).

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmp, cleanup } = require('./helpers')
const { findPlayer, preparePlayer, LINUX_HINT, PS1 } = require('../lib/player')

test.afterEach(cleanup)

test('macOS: afplay from /usr/bin', () => {
  assert.deepEqual(findPlayer({ platform: 'darwin', exists: (p) => p === '/usr/bin/afplay' }), { name: 'afplay', argv: ['/usr/bin/afplay', '{file}'] })
  assert.equal(findPlayer({ platform: 'darwin', exists: () => false }).name, null)
})

test('Linux: paplay first, then aplay, from the PATH; none names the packages', () => {
  const has = (set) => (p) => set.includes(p)
  assert.deepEqual(findPlayer({ platform: 'linux', PATH: '/usr/local/bin:/usr/bin', exists: has(['/usr/bin/paplay', '/usr/bin/aplay']) }), { name: 'paplay', argv: ['/usr/bin/paplay', '{file}'] })
  assert.deepEqual(findPlayer({ platform: 'linux', PATH: '/usr/bin', exists: has(['/usr/bin/aplay']) }), { name: 'aplay', argv: ['/usr/bin/aplay', '-q', '{file}'] })
  assert.deepEqual(findPlayer({ platform: 'linux', PATH: '/usr/bin:relative/bin', exists: has(['relative/bin/paplay']) }), { name: null, hint: LINUX_HINT })
  assert.match(LINUX_HINT, /pulseaudio-utils/)
  assert.match(LINUX_HINT, /alsa-utils/)
})

test('Linux, for real: a paplay on the PATH is found', () => {
  const dir = tmp()
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'paplay'), '#!/bin/sh\n', { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'aplay'), 'not executable', { mode: 0o644 })
  assert.deepEqual(findPlayer({ platform: 'linux', PATH: `/nonexistent:${bin}` }), { name: 'paplay', argv: [path.join(bin, 'paplay'), '{file}'] })
  fs.rmSync(path.join(bin, 'paplay'))
  assert.equal(findPlayer({ platform: 'linux', PATH: bin }).name, null)
})

test('Windows: PowerShell runs a script file with the path as its own argument, never inside the command text', () => {
  const p = findPlayer({ platform: 'win32', systemRoot: 'C:\\Windows', runDir: 'C:\\Users\\O\'Brien\\run', exists: () => true })
  assert.equal(p.name, 'powershell')
  assert.equal(p.argv[0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.ok(!p.argv.includes('-Command'))
  assert.equal(p.argv[p.argv.indexOf('-File') + 1], "C:\\Users\\O'Brien\\run\\play.ps1")
  assert.equal(p.argv.at(-1), '{file}')
  assert.equal(findPlayer({ platform: 'win32', exists: () => false }).name, null)
})

test('preparePlayer writes the Windows script and does nothing elsewhere', () => {
  const dir = tmp()
  const script = path.join(dir, 'play.ps1')
  preparePlayer({ name: 'powershell', argv: [], script })
  assert.equal(fs.readFileSync(script, 'utf8'), PS1)
  assert.match(PS1, /SoundPlayer \$Path/)
  preparePlayer({ name: 'afplay', argv: [] })
  preparePlayer(null)
})

test('an unknown system has no player', () => {
  assert.equal(findPlayer({ platform: 'freebsd' }).name, null)
})
