#!/usr/bin/env node
'use strict'
// A check of the streamed translation against the real claude (costs a fraction of a cent per text with Haiku):
//
//   node scripts/translate-stream-check.js [--to ru] [--model haiku] [--effort default] [--runs 1] [--whole] [--quiet]
//                                          [--raw <dir>] <file>...
//
// Each file is a reply's text as Speak would translate it (already cleaned for speech). It runs lib/pieces.js's
// translateReply exactly as the host does (the same split, the same argv, one --help check, the fence and the
// reminder on stdin, the word map for Russian, at most four runs at once) and prints each hand-over with the time it came, from the start, then:
// the first hand-over (the first sound, give or take the voice's own start), the longest silent gap of a voice that
// reads about 14 characters a second (it is told when it is starved, as the worker tells the host), the piece count,
// the tokens of every run (input, output, cache read, cache write) and the words left with a Latin letter or a digit.
// --whole translates the reply in one streamed run instead (as before pieces), for comparison. --quiet prints the
// numbers only, no text. The runs start in a new temp folder (never a project, never the app's data) and keep no
// session (--no-session-persistence); --raw <dir> also keeps each run's raw stream-json output there, to check the
// parser against. The texts and their translations go to this terminal only.

const { spawn: nodeSpawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createTranslator } = require('../lib/translate')
const { translateReply } = require('../lib/pieces')

const VOICE_CHARS_PER_S = 14 // the Russian voice's pace, about (measured on Silero at speed 1)

function parse(argv) {
  const o = { to: 'ru', model: 'haiku', effort: 'default', raw: null, runs: 1, whole: false, quiet: false, files: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (['--to', '--model', '--effort', '--raw', '--runs'].includes(a)) o[a.slice(2)] = argv[++i]
    else if (a === '--whole' || a === '--quiet') o[a.slice(2)] = true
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

/**
 * A voice that reads VOICE_CHARS_PER_S: each hand-over is read once the one before it was, and the voice tells the
 * job when it has read all it got (job.starved), as the worker does. gap() is its longest wait after the first sound.
 */
function voice(t0, starved) {
  let end = null // when the voice will have read all it got
  let longest = 0
  let wasStarved = false
  const timer = setInterval(() => {
    if (end !== null && !wasStarved && Date.now() > end) {
      wasStarved = true
      starved(true)
    }
  }, 50)
  return {
    hand(text) {
      const now = Date.now()
      if (end !== null && now > end) longest = Math.max(longest, now - end)
      if (wasStarved) {
        wasStarved = false
        starved(false)
      }
      end = Math.max(now, end === null ? now : end) + (text.length / VOICE_CHARS_PER_S) * 1000
    },
    stop: () => clearInterval(timer),
    gap: () => longest,
    spokenUntil: () => (end === null ? null : end - t0),
  }
}

const sec = (ms) => (ms === null || ms === undefined ? 'none' : (ms / 1000).toFixed(1) + ' s')

async function main() {
  const o = parse(process.argv.slice(2))
  if (!o.files.length) {
    process.stderr.write('usage: node scripts/translate-stream-check.js [--to ru] [--model haiku] [--effort default] [--runs 1] [--whole] [--quiet] [--raw <dir>] <file>...\n')
    process.exit(2)
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'speak-stream-check-'))
  try {
    for (const file of o.files) {
      const text = fs.readFileSync(file, 'utf8')
      for (let run = 1; run <= Number(o.runs); run++) {
        const raw = o.raw ? path.join(o.raw, path.basename(file) + '.' + run + '.stream.jsonl') : null
        if (raw) fs.writeFileSync(raw, '')
        const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }
        const tr = createTranslator({ spawn: spawnWith(raw ? (b) => fs.appendFileSync(raw, b) : null), cwd })
        process.stdout.write(`\n== ${path.basename(file)} run ${run}: ${text.length} chars into ${o.to} (${o.model}/${o.effort}${o.whole ? ', whole' : ''})\n`)
        const t0 = Date.now()
        let n = 0
        const said = []
        let job = null
        const v = voice(t0, (on) => job && job.starved(on))
        const onText = (t) => {
          v.hand(t)
          said.push(t)
          if (!o.quiet) process.stdout.write(`  +${((Date.now() - t0) / 1000).toFixed(1).padStart(5)} s  #${++n}  ${t}\n`)
          else n++
        }
        const pick = { to: o.to, model: o.model, effort: o.effort, onText }
        let r
        if (o.whole) {
          r = await tr.translateStream(text, pick)
          r = { ...r, pieces: 1 }
        } else {
          job = translateReply(tr, text, { ...pick, fix: tr.canFix(o.to) ? tr.fixWords : undefined })
          r = await job.done
        }
        v.stop()
        if (r.usage) for (const k of Object.keys(usage)) usage[k] += r.usage[k] || 0
        const all = said.join(' ')
        const latin = (all.match(/\S*[A-Za-z]\S*/g) || []).length
        const digits = (all.match(/\S*[0-9]\S*/g) || []).length
        process.stdout.write(
          `  ${r.ok ? 'ok' : 'FAILED: ' + r.reason}; first sound ${sec(r.firstMs)}, longest silent gap ${sec(v.gap())}, ` +
            `all handed over ${sec(Date.now() - t0)}, spoken until ${sec(v.spokenUntil())}; ${r.pieces} pieces, ${n} hand-overs, ` +
            `${all.length} chars${r.capped ? ', capped' : ''}${r.fixes ? `, ${r.fixes} word maps (${r.unfixed} failed)` : ''}; tokens in ${usage.input} out ${usage.output} cache read ${usage.cacheRead} ` +
            `cache write ${usage.cacheWrite}, $${usage.costUsd.toFixed(4)}; left: ${latin} Latin words, ${digits} with digits\n`
        )
      }
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

main().catch((e) => {
  process.stderr.write(String((e && e.stack) || e) + '\n')
  process.exit(1)
})
