'use strict'
// The fake claude's "translation" into a script the Russian voice reads: every Latin letter mapped to one Cyrillic
// letter (the length stays, so the cap tests keep their numbers), digits kept (a digit is what a test leaves for the
// fix step), a {braced} word kept in Latin with its braces dropped (a name the reminder did not get), and a tag kept as
// it is (a model that echoes the fence).
const FROM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const TO = 'абцдефгхийклмнопкрстуввкузАБЦДЕФГХИЙКЛМНОПКРСТУВВКУЗ'
const letters = (s) => s.replace(/[A-Za-z]/g, (c) => TO[FROM.indexOf(c)])
/** The fake's Cyrillic for s: {braced} words stay Latin (braces dropped), digits stay. */
const cyr = (s) =>
  String(s)
    .split(/(\{[^}]*\}|<[^>]*>)/)
    .map((part) => (/^\{[^}]*\}$/.test(part) ? part.slice(1, -1) : /^<[^>]*>$/.test(part) ? part : letters(part)))
    .join('')
const DIGITS = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять']
/** The fake word map's spoken form of a word: its letters mapped, each digit a word. */
const spoken = (w) => letters(String(w)).replace(/[0-9]/g, (d) => DIGITS[d] + ' ').trim()
module.exports = { cyr, spoken }
