'use strict'
// lib/detect.js: the voice's language from the text alone. Real-looking replies and announcements in each language,
// mixed Russian and English technical text, the owner's two cases for the 30% rule, and short or ambiguous text
// (English). The README's own paragraphs are a regression set of real English with Spanish-looking product names.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { detectLang, scriptLang, scripts, hits, WORDS, SHARED } = require('../lib/detect')
const { prose } = require('../lib/clean')
const LANG = require('../lib/languages')

const T = { timeout: 5000 }

test('English replies', T, () => {
  assert.equal(detectLang('Done. I removed the translation step, and the settings page no longer asks for a model.'), 'en')
  assert.equal(detectLang('The tests pass: 312 in node and 61 in the worker. There is one thing left to check by hand.'), 'en')
})

test('Russian replies, also full of English identifiers', T, () => {
  assert.equal(detectLang('Готово. Я убрал перевод, и страница настроек больше не спрашивает модель.'), 'ru')
  assert.equal(detectLang('Исправил clean.js: теперь toSpeech берёт язык, а limitSpeech режет по предложениям. Тесты npm test проходят.'), 'ru')
  assert.equal(detectLang(prose('Поправил `lib/detect.js` и `test/detect.test.js`:\n\n```js\nconst x = detectLang(text)\n```\n\nВсё работает.')), 'ru')
  // Mostly commands: inline code never votes, so the Cyrillic left is all there is.
  assert.equal(detectLang(prose('Запусти `npm run build && npm test`, потом `git push origin main`.')), 'ru')
})

test('Spanish, French, Italian and Portuguese replies', T, () => {
  assert.equal(detectLang('Listo. He quitado la traducción y ahora la página de ajustes ya no pide un modelo. Los tests pasan.'), 'es')
  assert.equal(detectLang('El archivo ya está listo.'), 'es')
  assert.equal(detectLang("C'est fait. J'ai retiré la traduction et la page des réglages ne demande plus de modèle. Les tests passent tous."), 'fr')
  assert.equal(detectLang('Fatto. Ho tolto la traduzione e la pagina delle impostazioni non chiede più un modello. Tutti i test sono verdi.'), 'it')
  assert.equal(detectLang('Pronto. Eu tirei a tradução e a página de configurações não pede mais um modelo. Os testes passam todos.'), 'pt-br')
})

test('Spanish and Portuguese, close as they are, are told apart', T, () => {
  assert.equal(detectLang('Esto es lo que hay: el servidor tiene que reiniciarse y los usuarios pueden esperar un poco.'), 'es')
  assert.equal(detectLang('Isso é o que tem: o servidor precisa reiniciar e os usuários podem esperar um pouco.'), 'pt-br')
})

test('words Spanish and Portuguese share count for both and never tell the two apart', T, () => {
  // "está" twice and "el" once: counted for Portuguese only, "está" made this Portuguese.
  assert.equal(detectLang('El servidor está en la red. La actualización está en curso.'), 'es')
  assert.equal(detectLang('O servidor está na rede. A atualização está em andamento.'), 'pt-br')
  assert.equal(detectLang('Está listo. Nada más.'), 'es')
  assert.equal(detectLang('Está pronto. Nada bem.'), 'pt-br')
  assert.equal(detectLang('Está. Nada. Algo.'), 'en', 'shared words alone tell no language')
  assert.equal(detectLang('¿Das soporte? ¿Das acceso?'), 'en', '"das" is Spanish too: it made this Portuguese')
  assert.equal(detectLang('Lo pasé pelo filtro. Da igual.'), 'en', '"pelo" and "da" are Spanish words too')
})

test('a single letter is no evidence: "y" in an English sentence stays English', T, () => {
  assert.equal(detectLang('Plot x vs y. Label y.'), 'en')
})

test('Hindi', T, () => {
  assert.equal(detectLang('हो गया। मैंने अनुवाद हटा दिया है और अब सेटिंग्स पेज मॉडल नहीं पूछता।'), 'hi')
  assert.equal(detectLang('मैंने clean.js और detect.js बदल दिए हैं, सब टेस्ट पास हैं।'), 'hi')
})

test('Devanagari vowel signs and the virama count as Devanagari, so a Hinglish reply is Hindi', T, () => {
  assert.deepEqual(scripts('मैंने'), { letters: 5, cyrillic: 0, devanagari: 5 }, 'म ै ं न े: two letters and three signs')
  assert.deepEqual(scripts('cafe\u0301'), { letters: 5, cyrillic: 0, devanagari: 0 }, 'a decomposed accent counts with its Latin letter')
  assert.equal(detectLang('मैंने race condition को ठीक कर दिया है और tests pass हो रहे हैं।'), 'hi')
  // 29% of the letters alone are Devanagari, 44% with their signs.
  assert.equal(detectLang('मैंने race condition fix कर दी है, सारे unit tests pass हो रहे हैं।'), 'hi')
})

test('announcements: only the script rule, since their templates are English', T, () => {
  assert.equal(scriptLang('Mail from Anna Petrova: El archivo ya está listo.'), 'en')
  assert.equal(scriptLang('Mail from Anna Petrova: договор подписан, оплата завтра.'), 'ru')
  assert.equal(scriptLang('Mail from Anna: बैठक कल सुबह है।'), 'hi')
  assert.equal(scriptLang('Standup with Олег in 2 minutes.'), 'en')
  assert.equal(scriptLang(''), 'en')
})

test('the 30% rule: an English template with a Russian subject is Russian; a short Russian quote stays English', T, () => {
  assert.equal(detectLang('Mail from Anna Petrova: договор подписан, оплата завтра.'), 'ru')
  assert.equal(detectLang('Standup with Олег in 2 minutes.'), 'en')
  assert.equal(detectLang('You asked me to "сделать проще", so I removed the translation step and the settings page from the plugin.'), 'en')
})

test('short or ambiguous text is English', T, () => {
  for (const t of ['What do I do next?', 'How do you do?', 'Um, is na the value?', '', '   ', '42', 'OK.', 'Hola.', 'Ciao!', 'Done.', 'Merci.', 'ya', 'Set x and y.', 'Use the el-select from Element UI.', 'Todo está listo.']) {
    assert.equal(detectLang(t), 'en', JSON.stringify(t))
  }
  assert.equal(detectLang(null), 'en')
  assert.equal(detectLang('Ελληνικά κείμενα εδώ'), 'en', 'a script Speak has no voice for')
})

test('two Latin languages mixed about equally stay English', T, () => {
  assert.equal(detectLang('El servidor ya está. Le serveur est prêt.'), 'en')
})

test('whole words only, any case, accents included', T, () => {
  assert.equal(hits('Theater thesis').en, 0, 'no match inside a word')
  assert.equal(hits('THE The the').en, 3)
  assert.equal(hits('più PIÙ').it, 2)
  assert.equal(hits('não'.normalize('NFD'))['pt-br'], 1, 'a decomposed accent still matches')
})

test('the lists: one per Latin language, lower case, no word in two lists, nothing a few letters can make by accident', T, () => {
  assert.deepEqual(Object.keys(WORDS).sort(), LANG.CODES.filter((c) => !LANG.of(c).script).sort())
  const seen = new Map()
  for (const [code, list] of Object.entries(WORDS)) {
    assert.ok(list.length >= 30 && list.length <= 50, code + ': ' + list.length + ' words')
    for (const w of list) {
      assert.equal(w, w.toLowerCase(), w)
      assert.ok([...w].length >= 2, code + ': a single letter ' + w)
      assert.ok(!seen.has(w), w + ' is in ' + seen.get(w) + ' and ' + code)
      seen.set(w, code)
    }
  }
  // The shared words are in no list of their own language: they count through SHARED alone.
  for (const { langs, words } of SHARED) {
    assert.ok(langs.length === 2 && langs.every((c) => WORDS[c]), langs.join())
    for (const w of words) {
      assert.ok(!seen.has(w), w + ' is shared and in ' + seen.get(w))
      assert.ok([...w].length >= 2, 'a single letter ' + w)
    }
  }
})

test("every paragraph of Speak's README is English", T, () => {
  const md = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8')
  const paras = md.split(/\n\s*\n/).filter((p) => p.trim())
  assert.ok(paras.length > 20)
  for (const p of paras) assert.equal(detectLang(prose(p)), 'en', p.slice(0, 80))
})
