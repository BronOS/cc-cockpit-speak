// The Recent panel: what Speak said lately in every window, newest first, with the playing item on top (Stop,
// how far along, time left) and Repeat on each row. Everything shown comes from the host's state message; the host
// checks every Repeat and Stop. Text is set with textContent only (labels are tab titles and mail subjects).
;(function () {
  'use strict'
  const L = globalThis.SpeakRecent
  const $ = (id) => document.getElementById(id)
  const NS = 'http://www.w3.org/2000/svg'
  const page = { m: null, got: 0, open: null, listJson: null, cardId: null }

  const ICONS = {
    reply: [['path', { fill: 'currentColor', d: 'M2 6h2.5L8 3v10L4.5 10H2z' }], ['path', { d: 'M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.3 6.3 0 0 1 0 9', stroke: 'currentColor', 'stroke-width': '1.4', fill: 'none', 'stroke-linecap': 'round' }]],
    inbox: [['rect', { x: '2', y: '3.5', width: '12', height: '9', rx: '1.5', stroke: 'currentColor', 'stroke-width': '1.3', fill: 'none' }], ['path', { d: 'M2.5 4.5 8 9l5.5-4.5', stroke: 'currentColor', 'stroke-width': '1.3', fill: 'none' }]],
    calendar: [['rect', { x: '2', y: '3', width: '12', height: '11', rx: '1.5', stroke: 'currentColor', 'stroke-width': '1.3', fill: 'none' }], ['path', { d: 'M2 6.5h12M5 1.5v3M11 1.5v3', stroke: 'currentColor', 'stroke-width': '1.3' }]],
    repeat: [['path', { d: 'M3 8a5 5 0 0 1 8.6-3.5M13 8a5 5 0 0 1-8.6 3.5', stroke: 'currentColor', 'stroke-width': '1.4', fill: 'none', 'stroke-linecap': 'round' }], ['path', { fill: 'currentColor', d: 'M12.8 1.8v3.6H9.2zM3.2 14.2v-3.6h3.6z' }]],
    stop: [['rect', { x: '4', y: '4', width: '8', height: '8', rx: '1.2', fill: 'currentColor' }]],
    autopilot: [['rect', { x: '3', y: '5', width: '10', height: '8', rx: '2', stroke: 'currentColor', 'stroke-width': '1.3', fill: 'none' }], ['circle', { cx: '6.2', cy: '9', r: '1', fill: 'currentColor' }], ['circle', { cx: '9.8', cy: '9', r: '1', fill: 'currentColor' }], ['path', { d: 'M8 5V2.8M6.5 2.5h3', stroke: 'currentColor', 'stroke-width': '1.3', 'stroke-linecap': 'round' }]],
    goto: [['path', { d: 'M6 3.5H3.5v9h9V10', stroke: 'currentColor', 'stroke-width': '1.4', fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }], ['path', { d: 'M8.5 2.5h5v5M13.2 2.8 7.5 8.5', stroke: 'currentColor', 'stroke-width': '1.4', fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }]],
  }

  function icon(name) {
    const svg = document.createElementNS(NS, 'svg')
    svg.setAttribute('class', 'i')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('aria-hidden', 'true')
    for (const [tag, attrs] of ICONS[name] || []) {
      const e = document.createElementNS(NS, tag)
      for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k])
      svg.appendChild(e)
    }
    return svg
  }

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag)
    for (const k of Object.keys(attrs || {})) {
      const v = attrs[k]
      if (v === undefined || v === null || v === false) continue
      if (k === 'text') e.textContent = v
      else if (k === 'on') for (const ev of Object.keys(v)) e.addEventListener(ev, v[ev])
      else e.setAttribute(k, v === true ? '' : String(v))
    }
    for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c)
    return e
  }

  const kindIcon = (kind, extra) => el('span', { class: 'kind' + (kind === 'reply' || kind === 'autopilot' ? ' reply' : '') + (extra ? ' ' + extra : '') }, icon(kind))

  let msgTimer = null
  function say(text) {
    $('msg').textContent = text || ''
    clearTimeout(msgTimer)
    if (text) msgTimer = setTimeout(() => ($('msg').textContent = page.m && page.m.testMode ? TEST_MODE : ''), 8000)
  }
  const TEST_MODE = 'Test mode: pieces are recorded, not played.'

  // ---- the now-playing card: drawn once per item, then patched in place as progress comes ----

  function patchCard() {
    const now = page.m && page.m.now
    if (!now || page.cardId !== now.id) return
    const v = L.cardView(now, Date.now() - page.got)
    $('now-title').textContent = v.title
    $('now-text').textContent = v.text
    $('now-piece').textContent = v.piece
    $('now-left').textContent = v.left || ''
    const bar = $('now-bar')
    bar.classList.toggle('unknown', v.percent === null)
    bar.firstChild.style.width = v.percent === null ? '' : v.percent + '%'
    const g = L.gotoView(now)
    const goto = $('now-goto')
    goto.hidden = !g
    if (g) {
      goto.disabled = g.disabled
      goto.title = g.title
      goto.setAttribute('aria-label', g.title)
    }
  }

  /** Go to tab: the host goes to the tab it recorded for this item; the reading goes on. */
  const gotoButton = (id, attrs) =>
    el(
      'button',
      {
        class: 'cc-icon',
        type: 'button',
        ...attrs,
        on: {
          click: (e) => {
            e.stopPropagation()
            say('')
            ccPanel.post({ type: 'goto', id })
          },
        },
      },
      icon('goto')
    )

  function drawCard() {
    const now = page.m && page.m.now
    const card = $('card')
    if (!now) {
      card.replaceChildren()
      page.cardId = null
      return
    }
    if (page.cardId === now.id) return patchCard()
    page.cardId = now.id
    const v = L.cardView(now, 0)
    const stop = el('button', { class: 'cc-btn', type: 'button', title: 'Stop', on: { click: () => ccPanel.post({ type: 'stop', id: now.id }) } }, icon('stop'), ' Stop')
    card.replaceChildren(
      el(
        'div',
        { class: 'now', 'aria-live': 'polite' },
        el('div', { class: 'now-top' }, kindIcon(v.kind, 'pulse'), el('span', { class: 'now-title', id: 'now-title' }), gotoButton(now.id, { id: 'now-goto', title: 'Go to tab', hidden: true }), stop),
        el('div', { class: 'now-text', id: 'now-text' }),
        el('div', { class: 'bar', id: 'now-bar' }, el('i')),
        el('div', { class: 'now-meta' }, el('span', { id: 'now-piece' }), el('span', { id: 'now-left' }))
      )
    )
    patchCard()
  }

  // ---- the list: redrawn only when it changed, keeping the opened row ----

  function drawList() {
    const m = page.m
    const recent = L.listed(m)
    const json = JSON.stringify([recent, m.ready && m.repeat])
    if (json === page.listJson) return
    page.listJson = json
    const list = $('list')
    if (!recent.length) {
      list.replaceChildren(m.now || !m.ready ? '' : el('div', { class: 'cc-empty' }, 'Nothing said yet.'))
      return
    }
    if (!recent.some((x) => x.id === page.open)) page.open = null
    const canRepeat = m.ready && m.repeat
    const rows = []
    for (const it of recent) {
      const v = L.rowView(it)
      const toggle = () => {
        page.open = page.open === it.id ? null : it.id
        page.listJson = null
        drawList()
        const row = document.querySelector('[data-id="' + CSS.escape(it.id) + '"]')
        if (row) row.focus()
      }
      const repeat = el(
        'button',
        {
          class: 'cc-icon',
          type: 'button',
          title: canRepeat ? 'Repeat' : 'Repeat (the voices are not ready)',
          disabled: !canRepeat,
          on: {
            click: (e) => {
              e.stopPropagation()
              say('')
              ccPanel.post({ type: 'repeat', id: it.id })
            },
          },
        },
        icon('repeat')
      )
      const g = L.gotoView(it)
      const goto = g ? gotoButton(it.id, { title: g.title, 'aria-label': g.title, disabled: g.disabled }) : null
      rows.push(
        el(
          'li',
          {
            class: 'cc-row',
            tabindex: '0',
            'data-id': it.id,
            'aria-expanded': page.open === it.id ? 'true' : 'false',
            'aria-selected': page.open === it.id ? 'true' : null,
            on: {
              click: toggle,
              keydown: (e) => {
                if (e.target !== e.currentTarget) return
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  toggle()
                }
              },
            },
          },
          el(
            'div',
            { class: 'cc-row-main' },
            el('span', { class: 'cc-row-title' }, kindIcon(it.kind), el('span', { class: 't', text: v.title }), v.badge ? el('span', { class: 'cc-badge violet', text: v.badge }) : null),
            el('span', { class: 'cc-row-meta', text: v.meta })
          ),
          el('span', { class: 'cc-row-actions' }, goto, repeat)
        )
      )
      if (page.open === it.id) rows.push(el('li', { class: 'expanded', text: it.text }))
    }
    list.replaceChildren(el('div', { class: 'section', text: 'Recent' }), el('ul', { class: 'cc-list' }, rows))
  }

  function drawNotice() {
    const n = L.notice(page.m)
    const box = $('notice')
    if (!n) return box.replaceChildren()
    box.replaceChildren(
      el('div', { class: 'cc-empty' }, el('div', { text: n.text }), n.settings ? el('div', { text: 'The gear above opens Speak’s settings.' }) : null)
    )
  }

  function draw() {
    const m = page.m
    if (!m) return
    if (m.serverMode) {
      $('card').replaceChildren()
      $('list').replaceChildren()
      page.listJson = null
      return drawNotice()
    }
    drawCard()
    drawNotice()
    drawList()
    if (m.testMode && !$('msg').textContent) $('msg').textContent = TEST_MODE
  }

  ccPanel.onMessage((m) => {
    if (!m || typeof m !== 'object') return
    if (m.type === 'state') {
      page.m = { ...m, recent: Array.isArray(m.recent) ? m.recent : [] }
      page.got = Date.now()
      draw()
    } else if (m.type === 'now') {
      if (!page.m || page.m.serverMode) return
      page.m = { ...page.m, now: m.now || null }
      page.got = Date.now()
      drawCard()
      drawList()
    } else if (m.type === 'refused') {
      say(m.reason)
    } else if (m.type === 'repeated' && m.result !== 'played' && m.result !== 'replaced') {
      say(m.result === 'failed' ? 'Repeat failed: see ccc speak status.' : 'Repeat ' + m.result + '.')
    }
  })

  // The host may have restarted, or the panel was hidden while posts went by: ask for the whole state each time.
  if (typeof ccPanel.onConnect === 'function') ccPanel.onConnect(() => ccPanel.post({ type: 'ready' }))
  else ccPanel.post({ type: 'ready' })

  setInterval(patchCard, 1000)
})()
