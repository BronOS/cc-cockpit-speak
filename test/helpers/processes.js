'use strict'
// ctx.processes.spawn for tests, over node:child_process: argv only, its own process group, byte stdio, kill
// SIGKILLs the group (as the app does). env is the test's addition (the app's spawn takes none).
const { spawn: nodeSpawn } = require('node:child_process')

function processes(env = {}) {
  const live = new Set()
  function spawn(argv, { cwd } = {}) {
    const child = nodeSpawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, detached: true, stdio: 'pipe' })
    if (!child.pid) {
      child.on('error', () => {})
      // The app's spawn throws when argv[0] cannot be run.
      throw new Error('cannot run ' + argv[0])
    }
    live.add(child)
    const exitListeners = []
    let exited = null
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    child.on('close', (code, signal) => {
      live.delete(child)
      exited = { code, signal }
      for (const l of exitListeners) l(exited)
    })
    return {
      pid: child.pid,
      write: (b) => child.stdin.write(Buffer.from(b)),
      end: () => child.stdin.end(),
      onData: (l) => (child.stdout.on('data', l), () => child.stdout.off('data', l)),
      onStderr: (l) => (child.stderr.on('data', l), () => child.stderr.off('data', l)),
      onExit: (l) => {
        if (exited) setImmediate(() => l(exited))
        else exitListeners.push(l)
        return () => {}
      },
      kill: () => {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // gone
        }
      },
    }
  }
  function killAll() {
    for (const c of live) {
      try {
        process.kill(-c.pid, 'SIGKILL')
      } catch {
        // gone
      }
    }
  }
  return { spawn, killAll }
}

module.exports = { processes }
