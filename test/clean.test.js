'use strict'
// The prototype's 8 to_speech tests (claude-config speak/tests/test_speak.py, SpeechText), case for case; its
// ninth, the chunks() test, moved with chunks() to the worker. Plus the plugin's own: an empty reply, Cyrillic kept
// for translation, the 6,000-character cut.
const test = require('node:test')
const assert = require('node:assert/strict')
const { toSpeech, limitSpeech, REST } = require('../lib/clean')

const said = (md, o) => toSpeech(md, o).join(' ')
const T = { timeout: 5000 }

test('code blocks and tables become one note each', T, () => {
  const md = 'Run this:\n\n```bash\nrm -rf /\necho hi\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nDone.'
  assert.equal(said(md), 'Run this. See the code on screen. See the table on screen. Done.')
})

test('paths are file names', T, () => {
  assert.equal(said('See `src/cli/args.ts:456` and `SKILL.md`.'), 'See args and skill.')
  assert.equal(said('It lives in ~/Projects/claude-config/speak/speak.py now.'), 'It lives in speak now.')
})

test('commit ids go with the words left hanging', T, () => {
  assert.equal(said('GitHub master is now at `4967b49`.'), 'GitHub master.')
  assert.equal(said('It sat on top without a conflict and is now `7ce778a`.'), 'It sat on top without a conflict.')
  assert.equal(said('Released v0.4.1 (3c25f2c) today.'), 'Released v0.4.1 today.')
})

test('a word like "on" before a full stop stays', T, () => {
  assert.equal(said('Send the prompt speak on.'), 'Send the prompt speak on.')
})

test('lists and headings are sentences', T, () => {
  const md = '## What changed\n- **Voice:** Heart\n- three tabs\n1. first step'
  assert.equal(said(md), 'What changed. Voice: Heart. three tabs. first step.')
})

test('links, URLs and symbols', T, () => {
  const md = 'Open [the docs](https://x.dev/a) or https://y.dev/b — Settings › Plugins, ~3 s, and/or 14–16.'
  assert.equal(said(md), 'Open the docs or a link, Settings, Plugins, about 3 s, and or or 14 to 16.')
})

test('identifiers in code read as words', T, () => {
  assert.equal(said('The `last_assistant_message` field, `--no-stream`.'), 'The last assistant message field, no-stream.')
})

test('other scripts and emoji', T, () => {
  const md = 'Done ✅. You said "давай сделаем это завтра", so I moved it 🚀. Ελληνικά and 中文 too, café.'
  assert.equal(said(md), 'Done. You said the Russian words, so I moved it. and too, café.')
})

test('an empty reply says nothing', T, () => {
  assert.deepEqual(toSpeech(''), [])
  assert.deepEqual(toSpeech('\n\n```\n```\n').filter((p) => p !== 'See the code on screen.'), [])
})

test('Cyrillic stays when the text goes to the translator next', T, () => {
  const md = 'You said "давай сделаем это завтра" 🚀.'
  assert.equal(said(md, { keepRussian: true }), 'You said "давай сделаем это завтра".')
  assert.equal(said('Ελληνικά and café', { keepRussian: true }), 'and café.')
})

test('a long reply is cut at a sentence within 6,000 characters, then the rest is on screen', T, () => {
  const s = 'This sentence is exactly fifty characters long ok. '
  const paras = [s.repeat(150).trim(), 'Never read.']
  const { text, cut } = limitSpeech(paras)
  assert.equal(cut, true)
  assert.ok(text.endsWith('\n' + REST))
  assert.ok(text.length <= 6000 + 1 + REST.length)
  assert.ok(!text.includes('Never read'))
  assert.ok(text.slice(0, -REST.length - 1).endsWith('ok.'))
})

test('a short reply is whole; a reply the app cut says so', T, () => {
  assert.deepEqual(limitSpeech(['One.', 'Two.']), { text: 'One.\nTwo.', cut: false })
  assert.deepEqual(limitSpeech(['One.'], { truncated: true }), { text: 'One.\n' + REST, cut: true })
})
