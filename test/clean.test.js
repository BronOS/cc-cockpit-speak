'use strict'
// The prototype's 8 to_speech tests (claude-config speak/tests/test_speak.py, SpeechText), case for case; its
// ninth, the chunks() test, moved with chunks() to the worker. Plus the plugin's own: an empty reply, the cleanup in
// the text's own language (its script kept, its notes, no English words added), prose() for the detector, the
// 6,000-character cut.
const test = require('node:test')
const assert = require('node:assert/strict')
const { toSpeech, prose, limitSpeech, REST } = require('../lib/clean')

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

test('Russian: Cyrillic and Latin stay, other scripts and emoji go, the notes are Russian', T, () => {
  const md = 'Готово ✅. Поправил `lib/clean.js` и README, см. https://x.dev/a.\n\n```js\nx()\n```\n\n| a |\n|---|\n\nΕλληνικά тоже.'
  assert.equal(said(md, { lang: 'ru' }), 'Готово. Поправил clean и README, см. Код на экране. Таблица на экране. тоже.')
})

test('a Latin-script language: stray Cyrillic is named in that language; Hindi drops it', T, () => {
  assert.equal(said('Dijiste "давай сделаем" ayer.', { lang: 'es' }), 'Dijiste las palabras en ruso ayer.')
  assert.equal(said('Tu as dit «давай» hier.', { lang: 'fr' }), 'Tu as dit les mots en russe hier.')
  assert.equal(said('आपने "давай" कहा', { lang: 'hi' }), 'आपने कहा।')
})

test('Hindi: the vowel signs and virama stay, a sentence ends with a danda, and the notes are Hindi', T, () => {
  const text = 'नमस्ते। यह क्लॉड का जवाब है। हिंदी में स्क्रिप्ट ठीक रहती है।'
  assert.equal(said(text, { lang: 'hi' }), text)
  assert.equal(said('फ़ाइल बदल दी गई\n\n```\nx\n```', { lang: 'hi' }), 'फ़ाइल बदल दी गई। कोड स्क्रीन पर है।')
})

test('other languages: no English words added, the range dash and & left as written, a URL left out', T, () => {
  const md = 'Abre [la guía](https://x.dev/a) o https://y.dev/b — Ajustes › Plugins, ~3 s, y/o 14–16 & más → listo.'
  assert.equal(said(md, { lang: 'es' }), 'Abre la guía o, Ajustes, Plugins, unos 3 s, y o 14–16 & más, listo.')
  assert.equal(said('Il est sur `4967b49` maintenant.', { lang: 'fr' }), 'Il est sur maintenant.')
  assert.equal(said('Il codice:\n\n```\nx\n```\n\n| a |', { lang: 'it' }), 'Il codice. Il codice è sullo schermo. La tabella è sullo schermo.')
  assert.equal(said('```\nx\n```', { lang: 'pt-br' }), 'O código está na tela.')
  assert.equal(said('Hecho café, naïve', { lang: 'es' }), 'Hecho café, naïve.')
})

test('~ before a number stays approximate, said in the text\'s language', T, () => {
  const cases = { en: 'about', ru: 'около', es: 'unos', fr: 'environ', it: 'circa', 'pt-br': 'cerca de', hi: 'लगभग' }
  for (const [lang, word] of Object.entries(cases)) assert.equal(said('~5', { lang }), word + ' 5' + (lang === 'hi' ? '।' : '.'), lang)
  assert.equal(said('Это займёт ~ 20 минут.', { lang: 'ru' }), 'Это займёт около 20 минут.')
  assert.equal(prose('~5 s'), '5 s.', 'prose adds nothing')
  assert.equal(said('~५ मिनट', { lang: 'hi' }), 'लगभग ५ मिनट।', 'any decimal digit, Devanagari\'s too')
  assert.equal(said('ETA~5 min'), 'ETA about 5 min.', 'the word stands apart from the one before it')
  assert.equal(said('(~5 s)'), '(about 5 s).')
})

test('a code span of any backtick run is code, as CommonMark has it: never prose, said as a command', T, () => {
  const md = 'Проверьте: ``npm run validateProductionDeploymentConfiguration``.'
  assert.equal(prose(md), 'Проверьте:.')
  assert.equal(said(md, { lang: 'ru' }), 'Проверьте: npm run validateProductionDeploymentConfiguration.')
  assert.equal(said('Run ```npm test``` and ``a`b`` now.'), 'Run npm test and ab now.')
  assert.equal(said('A lone `` backtick run stays text.'), 'A lone backtick run stays text.')
})

test('a code span may run over lines of its paragraph; a fence is a line of backticks and an info string alone', T, () => {
  const md = 'Проверьте: ``npm run\nvalidateProductionDeploymentConfiguration`` и всё.'
  assert.equal(prose(md), 'Проверьте: и всё.')
  assert.equal(said(md, { lang: 'ru' }), 'Проверьте: npm run validateProductionDeploymentConfiguration и всё.')
  // A code span at the start of a line is not a fence (a backtick fence's info string has no backtick).
  assert.equal(said('```npm test``` runs the suite.\n\nThen deploy.'), 'npm test runs the suite. Then deploy.')
  assert.equal(said('Run this:\n\n```bash title\nrm -rf /\n```\n\nDone.'), 'Run this. See the code on screen. Done.')
  assert.equal(said('````\n```\nstill code\n````\nDone.'), 'See the code on screen. Done.', 'a shorter run does not close a fence')
})

test('a reply with no letter or digit left once cleaned says nothing', T, () => {
  assert.deepEqual(toSpeech('完成了，测试都通过了。'), [])
  assert.deepEqual(toSpeech('完成了。\n\nDone.'), ['Done.'])
  assert.deepEqual(toSpeech('🚀 ✅ …'), [])
  assert.deepEqual(toSpeech('42'), ['42.'])
})

test('Russian read by another voice: one "the Russian words" for a run of Russian sentences and paragraphs', T, () => {
  assert.deepEqual(toSpeech('Готово.\n\nВсё работает.\n\nТесты проходят.'), ['the Russian words.'])
  assert.deepEqual(toSpeech('Готово: всё работает; тесты проходят.\nДа.'), ['the Russian words.'])
  assert.deepEqual(toSpeech('Готово.\n\nThen "да" and "нет" here.\n\nВсё.'), ['the Russian words.', 'Then the Russian words and the Russian words here.', 'the Russian words.'])
  assert.deepEqual(toSpeech('Готово.\n\nВсё работает.', { lang: 'es' }), ['las palabras en ruso.'])
  // Only what Speak put in for the Cyrillic collapses: the same words the author wrote stay as written.
  assert.deepEqual(toSpeech('the Russian words.\n\nthe Russian words.'), ['the Russian words.', 'the Russian words.'])
  assert.deepEqual(toSpeech('Готово.\n\nthe Russian words.'), ['the Russian words.', 'the Russian words.'])
})

test('a decomposed accent is composed, not dropped', T, () => {
  assert.equal(said('cafe\u0301 and está'.normalize('NFD')), 'café and está.')
})

test('prose for the detector: every script kept, nothing added, code, paths and URLs gone', T, () => {
  const md = 'Hi `npm test` 🚀 https://x.dev/y & 1–2 in ~/a/b.txt and clean.js, e.g. v0.4.1\n\n```\nconst x = 1\n```\n\n| a | b |\n\nдавай नमस्ते Ελληνικά'
  assert.equal(prose(md), 'Hi & 1–2 in and e.g. v0.4.1.\nдавай नमस्ते Ελληνικά.')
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

test('the rest is on screen in the reply\'s language; a Hindi reply is cut at its danda', T, () => {
  assert.deepEqual(limitSpeech(['Раз.'], { truncated: true, lang: 'ru' }), { text: 'Раз.\nОстальное на экране.', cut: true })
  assert.equal(limitSpeech(['Uno.'], { truncated: true, lang: 'es' }).text, 'Uno.\nEl resto está en la pantalla.')
  const { text } = limitSpeech(['एक वाक्य। दूसरा वाक्य। तीसरा वाक्य।'], { max: 25, lang: 'hi' })
  assert.equal(text, 'एक वाक्य। दूसरा वाक्य।\nबाकी स्क्रीन पर है।')
})
