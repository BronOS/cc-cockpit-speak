'use strict'
// The languages Speak speaks, in one table: the settings' list, which engine speaks each, the script its voice reads
// besides Latin, and the few sentences Speak itself adds to a text (lib/clean.js), said in the text's own language.
// Every language but Russian is spoken by Kokoro from the English install (its voices file holds them); Russian by
// Silero, which is its own install. Dropping a language is removing its row (and its function words in lib/detect.js).
//
// script: the letters the voice reads besides Latin ones (Silero and Kokoro's Hindi read Latin words acceptably, the
// owner checked): Cyrillic for Russian, Devanagari for Hindi; null for a Latin-script language.
// codeNote, tableNote: what a code block or a table is said as. rest: what a reply cut for speech ends with.
// about: what ~ before a number is said as ("~5 s" is "about 5 s"), an approximate quantity kept approximate.
// russianWords: what a run of Cyrillic is said as in a text read by a voice that cannot read it (it would spell it
// letter by letter); null drops it (Hindi: an English phrase would sound odder there than nothing).

const LANGUAGES = Object.freeze(
  [
    {
      code: 'en',
      name: 'English',
      engine: 'kokoro',
      script: null,
      codeNote: 'See the code on screen.',
      tableNote: 'See the table on screen.',
      rest: 'The rest is on screen.',
      about: 'about',
      russianWords: 'the Russian words',
    },
    {
      code: 'ru',
      name: 'Russian',
      engine: 'silero',
      script: 'Cyrillic',
      codeNote: 'Код на экране.',
      tableNote: 'Таблица на экране.',
      rest: 'Остальное на экране.',
      about: 'около',
      russianWords: null,
    },
    {
      code: 'es',
      name: 'Spanish',
      engine: 'kokoro',
      script: null,
      codeNote: 'El código está en la pantalla.',
      tableNote: 'La tabla está en la pantalla.',
      rest: 'El resto está en la pantalla.',
      about: 'unos',
      russianWords: 'las palabras en ruso',
    },
    {
      code: 'fr',
      name: 'French',
      engine: 'kokoro',
      script: null,
      codeNote: 'Le code est à l’écran.',
      tableNote: 'Le tableau est à l’écran.',
      rest: 'La suite est à l’écran.',
      about: 'environ',
      russianWords: 'les mots en russe',
    },
    {
      code: 'it',
      name: 'Italian',
      engine: 'kokoro',
      script: null,
      codeNote: 'Il codice è sullo schermo.',
      tableNote: 'La tabella è sullo schermo.',
      rest: 'Il resto è sullo schermo.',
      about: 'circa',
      russianWords: 'le parole in russo',
    },
    {
      code: 'pt-br',
      name: 'Portuguese (Brazil)',
      engine: 'kokoro',
      script: null,
      codeNote: 'O código está na tela.',
      tableNote: 'A tabela está na tela.',
      rest: 'O resto está na tela.',
      about: 'cerca de',
      russianWords: 'as palavras em russo',
    },
    {
      code: 'hi',
      name: 'Hindi',
      engine: 'kokoro',
      script: 'Devanagari',
      codeNote: 'कोड स्क्रीन पर है।',
      tableNote: 'तालिका स्क्रीन पर है।',
      rest: 'बाकी स्क्रीन पर है।',
      about: 'लगभग',
      russianWords: null,
    },
  ].map((l) => Object.freeze(l))
)

const CODES = Object.freeze(LANGUAGES.map((l) => l.code))
const of = (code) => LANGUAGES.find((l) => l.code === code) || null
/** The language's English name ("Spanish"), or the code itself for an unknown one. */
const nameOf = (code) => (of(code) ? of(code).name : String(code))
/** True for a language with its own install (Russian): the others come with the English voices. */
const ownInstall = (code) => !!of(code) && of(code).engine !== 'kokoro'

module.exports = { LANGUAGES, CODES, of, nameOf, ownInstall }
