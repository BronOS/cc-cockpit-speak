'use strict'
// The system's sound player, found once per runtime: nothing to install on macOS and Windows, a common package on
// Linux. Only finding it and its argv live here: the worker runs it (stop and order live in one place), replacing the
// argument "{file}" with a wav file it wrote itself.
//
// - macOS: /usr/bin/afplay (always there).
// - Linux: paplay (PulseAudio, and PipeWire's pulse layer), then aplay (ALSA), looked up on the host's PATH. None
//   found: the state names the packages to install.
// - Windows (untested: the cockpit has no Windows build): Windows PowerShell's System.Media.SoundPlayer, run as a
//   script file with the path as its one argument. "-Command" would glue the path into the command text, and a path
//   with a quote in it (a user folder like O'Brien) would then be code; "-File" passes it as an argument.

const fs = require('node:fs')
const path = require('node:path')

const LINUX_HINT = 'No sound player found: install pulseaudio-utils (paplay) or alsa-utils (aplay)'
const PS1_NAME = 'play.ps1'
const PS1 = "param([string]$Path)\r\n(New-Object System.Media.SoundPlayer $Path).PlaySync()\r\n"

function executable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** The first `name` on a POSIX `pathVar` (absolute folders only), as an absolute path, or null. */
function onPath(name, pathVar, isExe = executable) {
  for (const dir of String(pathVar || '').split(':')) {
    if (!dir || !dir.startsWith('/')) continue
    const p = path.posix.join(dir, name)
    if (isExe(p)) return p
  }
  return null
}

/**
 * { name, argv } with "{file}" in argv, or { name: null, hint }. `opts`: platform, PATH, systemRoot (Windows),
 * runDir (where the Windows script goes), exists (tests).
 */
function findPlayer(opts = {}) {
  const platform = opts.platform || process.platform
  const isExe = opts.exists || executable
  if (platform === 'darwin') {
    return isExe('/usr/bin/afplay') ? { name: 'afplay', argv: ['/usr/bin/afplay', '{file}'] } : { name: null, hint: 'afplay is missing from /usr/bin' }
  }
  if (platform === 'linux') {
    const find = (n) => onPath(n, opts.PATH, isExe)
    const pa = find('paplay')
    if (pa) return { name: 'paplay', argv: [pa, '{file}'] }
    const a = find('aplay')
    if (a) return { name: 'aplay', argv: [a, '-q', '{file}'] }
    return { name: null, hint: LINUX_HINT }
  }
  if (platform === 'win32') {
    const root = opts.systemRoot || 'C:\\Windows'
    const ps = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (!isExe(ps)) return { name: null, hint: 'Windows PowerShell is missing' }
    const script = path.win32.join(opts.runDir || '.', PS1_NAME)
    return { name: 'powershell', argv: [ps, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '{file}'], script }
  }
  return { name: null, hint: 'no sound player is known for this system' }
}

/** Writes the Windows player script where its argv expects it (a no-op elsewhere). */
function preparePlayer(player) {
  if (player && player.script) fs.writeFileSync(player.script, PS1)
}

module.exports = { findPlayer, preparePlayer, onPath, LINUX_HINT, PS1 }
