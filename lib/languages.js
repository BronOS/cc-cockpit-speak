'use strict'
// The languages Speak can translate into and speak, in one table: the settings' list, the translation prompt's
// name, the "rest is on screen" sentence a cut translation ends with, and which engine speaks it. Every language
// but Russian is spoken by Kokoro from the English install (its voices file holds them); Russian by Silero, which
// is its own install. Dropping a language is removing its row.
// ownScript: the voice reads only its own script, never a Latin letter or a digit (Silero spells Latin letters one
// by one and reads digits badly; Kokoro's Hindi reads Devanagari). Such a target gets a reminder after the text
// (lib/translate.js), written for the script named here, and a reply's fix step (lib/pieces.js).

const LANGUAGES = Object.freeze(
  [
    { code: 'en', name: 'English', prompt: 'English', engine: 'kokoro', rest: 'The rest is on screen.' },
    { code: 'ru', name: 'Russian', prompt: 'Russian', engine: 'silero', rest: 'Остальное на экране.', script: 'Cyrillic', ownScript: true },
    { code: 'es', name: 'Spanish', prompt: 'Spanish', engine: 'kokoro', rest: 'El resto está en la pantalla.' },
    { code: 'fr', name: 'French', prompt: 'French', engine: 'kokoro', rest: 'La suite est à l’écran.' },
    { code: 'it', name: 'Italian', prompt: 'Italian', engine: 'kokoro', rest: 'Il resto è sullo schermo.' },
    { code: 'pt-br', name: 'Portuguese (Brazil)', prompt: 'Brazilian Portuguese', engine: 'kokoro', rest: 'O resto está na tela.' },
    // Devanagari: the voice reads its own script; a name left in Latin letters would be read badly.
    { code: 'hi', name: 'Hindi', prompt: 'Hindi', engine: 'kokoro', rest: 'बाकी स्क्रीन पर है।', script: 'Devanagari', ownScript: true },
  ].map((l) => Object.freeze(l))
)

const CODES = Object.freeze(LANGUAGES.map((l) => l.code))
const of = (code) => LANGUAGES.find((l) => l.code === code) || null
/** The language's English name ("Spanish"), or the code itself for an unknown one. */
const nameOf = (code) => (of(code) ? of(code).name : String(code))
/** True for a language with its own install (Russian): the others come with the English voices. */
const ownInstall = (code) => !!of(code) && of(code).engine !== 'kokoro'

module.exports = { LANGUAGES, CODES, of, nameOf, ownInstall }
