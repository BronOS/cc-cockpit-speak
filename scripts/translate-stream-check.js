#!/usr/bin/env node
'use strict'
// A check of the streamed translation against the real claude (costs a fraction of a cent per text with Haiku):
//
//   node scripts/translate-stream-check.js [--to ru] [--model haiku] [--effort default] [--raw <dir>] <file>...
//
// Each file is a reply's text as Speak would translate it (already cleaned for speech). It runs lib/translate.js's
// translateStream exactly as the host does (the same argv, the --help check, the fence on stdin) and prints each
// sentence with the time it arrived, from the start of the translation, then the time to the first sentence and the
// whole. The runs start in a new temp folder (never a project, never the app's data) and keep no session
// (--no-session-persistence); --raw <dir> also keeps each run's raw stream-json output there, to check the parser
// against. The texts and their translations go to this terminal only.

const { spawn: nodeSpawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createTranslator } = require('../lib/translate')

function parse(argv) {
  const o = { to: 'ru', model: 'haiku', effort: 'default', raw: null, files: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (['--to', '--model', '--effort', '--raw'].includes(a)) o[a.slice(2)] = argv[++i]
    else o.files.push(a)
  }
  return o
}

/** ctx.processes.spawn as the app has it: argv only, its own process group, byte stdio, kill = SIGKILL the group. */
function spawnWith(tee) {
  return (argv, { cwd } = {}) => {
    const child = nodeSpawn(argv[0], argv.slice(1), { cwd, detached: true, stdio: 'pipe' })
    if (!child.pid) throw new Error('cannot run ' + argv[0])
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    const isRun = argv.includes('-p')
    return {
      pid: child.pid,
      write: (b) => child.stdin.write(Buffer.from(b)),
      end: () => child.stdin.end(),
      onData: (l) => child.stdout.on('data', (b) => (isRun && tee && tee(b), l(b))),
      onStderr: (l) => child.stderr.on('data', l),
      onExit: (l) => child.on('close', (code, signal) => l({ code, signal })),
      kill: () => {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // gone
        }
      },
    }
  }
}

async function main() {
  const o = parse(process.argv.slice(2))
  if (!o.files.length) {
    process.stderr.write('usage: node scripts/translate-stream-check.js [--to ru] [--model haiku] [--effort default] [--raw <dir>] <file>...\n')
    process.exit(2)
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'speak-stream-check-'))
  try {
    for (const file of o.files) {
      const text = fs.readFileSync(file, 'utf8')
      const raw = o.raw ? path.join(o.raw, path.basename(file) + '.stream.jsonl') : null
      if (raw) fs.writeFileSync(raw, '')
      const tr = createTranslator({ spawn: spawnWith(raw ? (b) => fs.appendFileSync(raw, b) : null), cwd })
      process.stdout.write(`\n== ${path.basename(file)}: ${text.length} chars into ${o.to} (${o.model}/${o.effort})\n`)
      const t0 = Date.now()
      let n = 0
      const r = await tr.translateStream(text, {
        to: o.to,
        model: o.model,
        effort: o.effort,
        onText: (t) => process.stdout.write(`  +${((Date.now() - t0) / 1000).toFixed(1).padStart(5)} s  #${++n}  ${t}\n`),
      })
      const total = ((Date.now() - t0) / 1000).toFixed(1)
      const first = r.firstMs === null ? 'none' : (r.firstMs / 1000).toFixed(1) + ' s'
      process.stdout.write(`  ${r.ok ? 'ok' : 'FAILED: ' + r.reason}; first sentence ${first}, whole ${total} s, ${n} hand-overs${r.capped ? ', capped' : ''}\n`)
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

main().catch((e) => {
  process.stderr.write(String((e && e.stack) || e) + '\n')
  process.exit(1)
})
