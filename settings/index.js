'use strict'
// The Speak settings page (Settings › Plugins › Speak; app scope only): the voices and their install, when to
// speak, and translation, as in the approved mockup. Every change is sent at once as the whole settings
// ({ type: 'save', settings }) and the host checks it (lib/settings.js); a refusal puts the stored value back and
// shows the reason. Play asks the host for a sample of the picked voice (runtime.sample). Every string goes in
// through textContent or a value, never as markup. The decisions are in logic.js (SpeakLogic).
//
// Host messages: state { settings, runtime, voices, groups, tabsOn, models, efforts, speed, lead, lastError,
// serverMode, replies }, saved, refused { reason }, played { lang }, fatal { reason }.
// Page messages: ready, save { settings }, play { lang, voice, speed }, stopSample, install { russian }, cancel,
// remove.

const L = globalThis.SpeakLogic
const page = { st: null, draft: null, error: null, playing: null, confirmRemove: false, fatal: null, seen: null }
const $ = (id) => document.getElementById(id)

function el(tag, props, ...children) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') n.className = v
    else if (k === 'text') n.textContent = v
    else if (k === 'value') n.value = v
    else if (k === 'checked') n.checked = v === true
    else if (k === 'disabled') n.disabled = v === true
    else if (k === 'selected') n.selected = v === true
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v))
  }
  // A child may be a list (a row's control is often several elements): flattened, empty ones left out.
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) n.append(c)
  return n
}

const btn = (label, onclick, o = {}) => el('button', { type: 'button', class: o.cls, disabled: o.disabled, title: o.title, onclick }, label)
const option = (value, label, selected, disabled) => el('option', { value, text: label, selected, disabled })

function group(title, desc, actions, ...cards) {
  return el(
    'section',
    { class: 'cc-settings-group' },
    el('div', { class: 'cc-settings-head' }, el('h3', { text: title }), desc ? el('p', { class: 'cc-settings-desc', text: desc }) : null, actions ? el('div', { class: 'cc-settings-actions' }, actions) : null),
    el('div', { class: 'cc-settings-card' }, ...cards)
  )
}

function row(label, help, control, forId) {
  return el(
    'div',
    { class: 'cc-settings-row' },
    el('div', { class: 'cc-settings-row-text' }, label instanceof Node ? label : el(forId ? 'label' : 'span', { class: 'cc-settings-label', for: forId, text: label }), help ? el('span', { class: 'cc-settings-help', text: help }) : null),
    el('div', { class: 'cc-settings-control row-inline' }, control)
  )
}

function save(next) {
  page.draft = next
  page.error = null
  ccPanel.post({ type: 'save', settings: next })
  render()
}
const change = (pathParts, value) => save(L.withChange(page.draft, pathParts, value))

function playButton(lang, voice, enabled) {
  const on = page.playing === lang
  return btn(on ? '■ Stop' : '▶ Play', () => {
    if (page.playing) {
      ccPanel.post({ type: 'stopSample' })
      page.playing = null
    } else {
      page.playing = lang
      ccPanel.post({ type: 'play', lang, voice, speed: page.draft.speed })
    }
    render()
  }, { cls: 'play', disabled: !enabled })
}

function voiceSelect(id, lang, list, value, enabled) {
  return el(
    'select',
    { id, disabled: !enabled, onchange: (e) => change(['voices', lang], e.target.value) },
    ...(list.length ? list : value ? [{ id: value, label: value }] : []).map((v) => option(v.id, v.label || v.id, v.id === value))
  )
}

function chip(c) {
  return el('span', { class: 'state' + (c.off ? ' off' : '') }, c.spinner ? el('span', { class: 'cc-spinner', style: 'width:10px;height:10px' }) : el('i'), c.label)
}

function voicesGroup(st, d) {
  const v = L.installView(st.runtime)
  const desc = 'Everything runs on this computer. Installed once, in the plugin\'s own folder.'
  const cards = []
  if (v.mode === 'absent') {
    cards.push(row('Voice runtime missing', 'This copy of Speak has no voice runtime; reinstall the plugin.', null))
  } else if (v.mode === 'unsupported') {
    cards.push(row('Not supported on this computer', 'Speak\'s voices install on macOS (Apple silicon) and Linux (x64).', null))
  } else if (v.mode === 'missing') {
    cards.push(row('English voices', 'About 0.5 GB: a private Python and the Kokoro model. Nothing is installed into your system.', btn('Install', () => ccPanel.post({ type: 'install', russian: false }), { cls: 'cc-primary' })))
  } else if (v.mode === 'installing') {
    const label = el('span', { class: 'cc-settings-label', text: v.lang === 'ru' ? 'Russian voices' : 'English voices' })
    const done = (page.seen ? page.seen.steps : []).slice(0, -1).map((s) => el('li', { class: 'done', text: s }))
    const text = el('div', { class: 'cc-settings-row-text' }, label, el('ul', { class: 'steps' }, ...done, el('li', { class: 'now', id: 'step', text: v.step })))
    const bar = el('div', { class: 'progress' }, el('div', { id: 'bar', style: 'width:' + (v.percent === null ? 30 : v.percent) + '%' }))
    cards.push(el('div', { class: 'cc-settings-row' }, text, el('div', { class: 'cc-settings-control column' }, bar, btn('Cancel', () => ccPanel.post({ type: 'cancel' }), { cls: 'cc-ghost' }))))
  } else if (v.mode === 'error') {
    cards.push(row('The voices stopped', v.error, [btn('Install again', () => ccPanel.post({ type: 'install', russian: false })), removeButton()]))
  } else {
    const ready = true
    cards.push(row('English voice', 'Kokoro. Play reads a sample sentence.', [voiceSelect('en', 'en', st.voices.en || [], d.voices.en, ready), playButton('en', d.voices.en, ready)], 'en'))
    const out = el('span', { id: 'speedOut', text: Number(d.speed).toFixed(2) })
    const slider = el('input', {
      id: 'speed',
      type: 'range',
      min: st.speed.min,
      max: st.speed.max,
      step: st.speed.step,
      value: d.speed,
      oninput: (e) => (out.textContent = Number(e.target.value).toFixed(2)),
      onchange: (e) => change(['speed'], Number(e.target.value)),
    })
    // Silero changes speed only in five steps (the worker takes the nearest), so say so where Russian is in use.
    const russian = d.translate.to === 'ru'
    cards.push(row('Speed', '1.0 is the voice\'s own pace.' + (russian ? ' Russian voices: five steps.' : ''), [slider, out], 'speed'))
    // No Install Russian here: Russian is installed from its row under Translation, once it is picked.
    const installed = v.ru ? 'English, the voices of the Kokoro languages, and Russian.' : 'English and the voices of the Kokoro languages, 0.5 GB. Russian, when you pick it under Translation: 1.0 GB more.'
    cards.push(row('Installed', installed, removeButton()))
    if (!v.player) cards.push(row('No sound player found', 'Install one: on Linux the package pulseaudio-utils (paplay) or alsa-utils (aplay).', null))
  }
  if (st.lastError) cards.push(el('div', { class: 'cc-settings-row' }, el('div', { class: 'cc-settings-row-text' }, el('span', { class: 'cc-settings-label', text: 'Last error' }), el('span', { class: 'cc-settings-help', text: st.lastError }))))
  const nodes = [group('Voices', desc, chip(v.chip), ...cards)]
  if (v.mode === 'missing') nodes.push(el('p', { class: 'muted', text: 'Until then the tab menu switch is there but greyed out.' }))
  return nodes
}

function removeButton() {
  if (!page.confirmRemove) return btn('Remove all', () => ((page.confirmRemove = true), render()), { cls: 'cc-ghost' })
  return el(
    'span',
    { class: 'row-inline' },
    el('span', { class: 'muted', text: 'Remove the voices and the private Python?' }),
    btn('Remove', () => {
      page.confirmRemove = false
      ccPanel.post({ type: 'remove' })
      render()
    }, { cls: 'cc-danger' }),
    btn('Keep', () => ((page.confirmRemove = false), render()), { cls: 'cc-ghost' })
  )
}

function whenGroup(st, d) {
  const pause = el('label', { class: 'row-inline' }, el('input', { type: 'checkbox', checked: d.paused, onchange: (e) => change(['paused'], e.target.checked) }), ' Pause all')
  const replies = row('Claude replies', st.replies ? 'Per tab: right-click a Claude tab › Read replies aloud. Your next prompt in that tab stops it.' : 'This version of cc-cockpit cannot pass replies to plugins; update it.', el('span', { class: 'muted', text: L.tabsOnText(st.tabsOn) }))
  const inboxLabel = el('label', { class: 'cc-settings-label' }, el('input', { type: 'checkbox', checked: d.inbox.on, onchange: (e) => change(['inbox', 'on'], e.target.checked) }), ' New Inbox items')
  const groups = el(
    'div',
    { class: 'groups' },
    ...L.groupChoices(st.groups, d.inbox.groups).map((g) =>
      el('label', { title: g.missing ? 'Not a group of Inbox in this window now' : undefined }, el('input', { type: 'checkbox', checked: d.inbox.groups.includes(g.id), disabled: !d.inbox.on, onchange: (e) => change(['inbox', 'groups'], L.toggleGroup(d.inbox.groups, g.id, e.target.checked)) }), ' ' + g.name)
    )
  )
  const inboxHelp = '"Mail from Anna: the contract is signed." Never the ones already read, done or older than 15 minutes.' + (st.groups ? '' : ' Inbox is not on in this project, so its groups are not listed.')
  const calLabel = el('label', { class: 'cc-settings-label' }, el('input', { type: 'checkbox', checked: d.calendar.on, onchange: (e) => change(['calendar', 'on'], e.target.checked) }), ' Upcoming meetings')
  const lead = el('input', {
    type: 'number',
    min: st.lead.min,
    max: st.lead.max,
    value: d.calendar.lead,
    style: 'width:56px',
    'aria-label': 'Minutes before',
    disabled: !d.calendar.on,
    onchange: (e) => {
      const n = L.leadOf(e.target.value, st.lead)
      if (n === null) {
        e.target.value = d.calendar.lead
        page.error = 'The lead time is a whole number of minutes from ' + st.lead.min + ' to ' + st.lead.max + '.'
        render()
      } else change(['calendar', 'lead'], n)
    },
  })
  return group(
    'When to speak',
    'Each one on its own.',
    pause,
    replies,
    row(inboxLabel, inboxHelp, groups),
    row(calLabel, '"Standup in 2 minutes." Declined and all-day events are skipped.', [lead, ' minutes before']),
    row(
      el('label', { class: 'cc-settings-label' }, el('input', { type: 'checkbox', checked: d.autopilot.on, onchange: (e) => change(['autopilot', 'on'], e.target.checked) }), ' Autopilot picks up a task'),
      '"Autopilot is on it: Deploy failed on www." Said when Autopilot opens a Claude tab for an item; not for its quick actions (mark read). Needs the Autopilot plugin.',
      el('span', { class: 'muted', text: 'on by default' })
    )
  )
}

function translationGroup(st, d) {
  const view = L.installView(st.runtime)
  const ready = view.mode === 'ready'
  const langs = Array.isArray(st.languages) ? st.languages : []
  const to = el(
    'select',
    { id: 'tr', onchange: (e) => change(['translate', 'to'], e.target.value) },
    option('off', 'Off', d.translate.to === 'off'),
    ...langs.map((l) => option(l.code, l.name, d.translate.to === l.code))
  )
  const model = el('select', { id: 'model', style: 'min-width:110px', 'aria-label': 'Model', onchange: (e) => change(['translate', 'model'], e.target.value) }, ...st.models.map((m) => option(m, L.MODEL_LABELS[m] || m, m === d.translate.model)))
  const effort = el('select', { style: 'min-width:110px', 'aria-label': 'Effort', onchange: (e) => change(['translate', 'effort'], e.target.value) }, ...st.efforts.map((m) => option(m, L.EFFORT_LABELS[m] || m, m === d.translate.effort)))
  return group(
    'Translation',
    'Speak in another language than the text. Claude translates, on your subscription: with Haiku, about a tenth of a cent per reply, 3 to 8 seconds.',
    null,
    row('Translate into', 'Everything spoken: replies, Inbox, meetings and Autopilot. If it fails or takes over 30 seconds, the original text is spoken.', [to, el('span', { class: 'muted', text: 'with' }), model, effort], 'tr'),
    pickedVoiceRow(st, d, langs.find((l) => l.code === d.translate.to), ready)
  )
}

/**
 * The voice of the picked language, under Translate into: none for Off or English (the English voice is under
 * Voices); a Kokoro language's voices come with the English install; one with its own install (Russian) offers
 * Install until it is there.
 */
function pickedVoiceRow(st, d, lang, ready) {
  if (!lang || lang.code === 'en') return null
  const label = lang.name + ' voice'
  const list = st.voices[lang.code] || []
  const pick = () => [voiceSelect(lang.code, lang.code, list, d.voices[lang.code], ready), playButton(lang.code, d.voices[lang.code], ready)]
  if (!lang.ownInstall) return row(label, 'Kokoro. Comes with the English voices, nothing more to install. Less natural than the English ones: listen first.', pick(), lang.code)
  const installed = !!(st.runtime && st.runtime.voices && st.runtime.voices[lang.code])
  if (installed) return row(label, 'Silero. Free for personal, non-commercial use.', pick(), lang.code)
  return row(label, 'Silero, free for personal, non-commercial use. 1.0 GB more to install.', ready ? btn('Install', () => ccPanel.post({ type: 'install', russian: true }), { cls: 'cc-primary' }) : null, lang.code)
}

function render() {
  const main = $('main')
  const err = $('error')
  err.replaceChildren(page.error ? el('div', { class: 'cc-error-line', text: page.error }) : '')
  if (page.fatal) return main.replaceChildren(el('p', { class: 'cc-empty', text: page.fatal }))
  const st = page.st
  if (!st) return main.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }))
  if (st.testMode) err.append(el('div', { class: 'cc-error-line', text: 'Test mode: pieces are recorded, not played (test-mode.json in Speak’s data folder).' }))
  if (st.serverMode) return main.replaceChildren(el('p', { class: 'cc-empty', text: 'Speak works in the desktop app only: in server mode the speakers would be the server\'s.' }))
  const d = page.draft
  main.replaceChildren(
    el('p', { class: 'sub-title', text: 'Reads Claude\'s replies, new Inbox items and upcoming meetings aloud, on this computer.' }),
    ...voicesGroup(st, d),
    whenGroup(st, d),
    translationGroup(st, d)
  )
}

ccPanel.onMessage((m) => {
  if (!m || typeof m !== 'object') return
  if (m.type === 'state') {
    const patch = L.progressOnly(page.st, m)
    page.seen = L.stepsSeen(page.seen, L.installView(m.runtime))
    page.st = m
    if (patch && $('bar') && $('step')) {
      // Progress only: the bar and the step text change in place, so an open drop-down or a typed value stays.
      const v = L.installView(m.runtime)
      $('bar').style.width = (v.percent === null ? 30 : v.percent) + '%'
      $('step').textContent = v.step
      return
    }
    page.draft = m.settings
    if (page.playing && !(m.runtime && m.runtime.phase === 'ready')) page.playing = null
    render()
  } else if (m.type === 'saved') {
    page.error = null
    render()
  } else if (m.type === 'refused') {
    page.error = String(m.reason || 'Refused')
    page.playing = null
    if (page.st) page.draft = page.st.settings
    render()
  } else if (m.type === 'played') {
    if (page.playing === m.lang) page.playing = null
    render()
  } else if (m.type === 'fatal') {
    page.fatal = String(m.reason || 'Speak settings are not available here.')
    render()
  }
})

render()
// Posts queue until the page's port arrives.
ccPanel.post({ type: 'ready' })
