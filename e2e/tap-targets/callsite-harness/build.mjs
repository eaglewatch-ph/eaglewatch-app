// e2e/tap-targets/callsite-harness/build.mjs
//
// Renders the shapes in cases.mjs into two static pages — before.html and
// after.html — against the app's OWN compiled Tailwind sheet, then a WebKit run
// measures both. Run via `node e2e/tap-targets/callsite-harness/run.mjs`.
//
// Two things this file must keep doing:
//   1. Emit a <meta name="viewport">. Without it WebKit lays a file:// page out
//      at 980px and every `md:` revert is active AT A 390px VIEWPORT — #1009's
//      harness reported "no change" on all six real fixes because of this.
//   2. Merge classes through the app's own tailwind-merge, never by
//      concatenation, or two competing `min-h-` land on one element.

import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import clsx from 'clsx'
import { twMerge } from 'tailwind-merge'
import { CASES, SIZED_CASES } from './cases.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const OUT_DIR = join(HERE, '.out')

/** The app's `cn` — lib/utils.ts, byte for byte. */
const cn = (...inputs) => twMerge(clsx(inputs))

/**
 * 🚨 Escape every case string that reaches the page as TEXT.
 *
 * A `note`/`site` mentioning a tag — "TAP_MD on a native `<select>`" — was
 * pasted raw into the `<h2>` and the parser opened a REAL `<select>`, which then
 * swallowed the case below it. `data-probe="…:0"` came back MISSING and the
 * neighbouring case measured a width it never has. That reads as a broken probe,
 * not as a corrupted document, and it is the same "unmeasured looks like
 * unchanged" shape the rest of this harness is built against.
 */
const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function control(c, variant, i) {
  const extra = variant === 'after' ? c.after.control : ''
  const cls = cn(c.control, extra)
  // A native <input> is a REPLACED element: it generates no ::before, which is
  // why the slop family is illegal on it and why the harness must render the
  // real tag rather than a stand-in <button>.
  if (c.nativeInput) {
    return `<input type="checkbox" data-probe="${c.id}:${i}" class="${cls}">`
  }
  return (
    `<button type="button" role="${c.role}" aria-checked="false" ` +
    `data-probe="${c.id}:${i}" class="${cls}"></button>`
  )
}

function labelOpen(c, variant, cls, forId) {
  const tag = variant === 'before' && c.beforeWrapperTag ? c.beforeWrapperTag : 'label'
  const attr = forId && tag === 'label' ? ` for="${forId}"` : ''
  return { open: `<${tag}${attr} class="${cls}">`, close: `</${tag}>` }
}

function renderOne(c, variant, i) {
  const wrapAfter = variant === 'after' ? c.after.wrapper : ''
  const extraAfter = variant === 'after' ? (c.wrapperAfterExtra ?? '') : ''

  // Split shapes: the row is a plain <div>, the <label> is a sibling of the
  // control (a real `htmlFor` association, which is what forwards the tap).
  if (c.split) {
    const lblCls = cn(c.wrapperBase ?? '', wrapAfter, c.wrapper, extraAfter)
    const forId = `${c.id}-${variant}-${i}`
    const lbl =
      `<label for="${forId}" class="${lblCls}">${c.text}` +
      (c.description
        ? `<span class="block text-xs text-muted-foreground">${c.description}</span>`
        : '') +
      `</label>`
    const ctl = control(c, variant, i).replace(
      'data-probe',
      `id="${forId}" data-probe`,
    )
    const inner = c.controlFirst ? ctl + lbl : lbl + ctl
    return `<div class="${c.row}">${inner}</div>`
  }

  // Wrapping shapes: the <label> contains the control (implicit association).
  const cls = cn(wrapAfter, c.wrapper, extraAfter)
  // `forAttr` models the shape CandidateCard actually ships: a <label> that
  // BOTH wraps the control and carries `htmlFor`. If any engine honoured both
  // associations the control would toggle twice — run.mjs clicks it and counts.
  const forId = c.forAttr ? `${c.id}-${variant}-${i}` : null
  const ctl = forId
    ? control(c, variant, i).replace('data-probe', `id="${forId}" data-probe`)
    : control(c, variant, i)
  const body = c.text
    ? c.textFirst
      ? `<span class="text-xs">${c.text}</span>${ctl}`
      : `${ctl}<span class="text-sm">${c.text}</span>`
    : ctl
  const tag = labelOpen(c, variant, cls, forId)
  return tag.open + body + tag.close
}

/**
 * A `sized` case's item, as the REAL tag.
 *
 * 🚨 The tag is the whole point for `<select>`. WebKit ignores `min-height` on a
 * native select and discards its padding with it, so a select handed `TAP_MD`
 * measures ~23px on an iPhone — smaller than the 36px it started at — while
 * Chromium, `getBoundingClientRect` and a desktop screenshot all agree it is
 * 44px. Rendering a stand-in `<button>` here would reproduce the Chromium
 * answer and certify the bug. `CONTROL-select-with-min-h` in cases.mjs is the
 * positive control that keeps this honest.
 */
function sizedItem(c, cls, label, i) {
  const probe = `data-probe="${c.id}:${i}"`
  switch (c.tag) {
    case 'th':
    case 'td':
      // A sortable header / dense body cell that takes the tap itself. Rendered
      // as the real tag inside a real <table> (see renderCase) because a
      // table-cell is the one box whose height the TABLE decides — a stand-in
      // <div> would answer the question about a div.
      return `<${c.tag} ${probe} class="${cls}">${esc(label)}</${c.tag}>`
    case 'a':
      // No href target — clickOnce skips sized cases, and a real navigation
      // would end the measurement run.
      return `<a role="button" ${probe} class="${cls}">${esc(label)}</a>`
    case 'input':
      return `<input type="${c.inputType ?? 'text'}" value="${esc(label)}" ${probe} class="${cls}">`
    case 'select':
      return `<select ${probe} class="${cls}"><option>${esc(label)}</option></select>`
    case 'textarea':
      return `<textarea ${probe} class="${cls}">${esc(label)}</textarea>`
    default:
      return `<button type="button" ${probe} class="${cls}">${esc(label)}</button>`
  }
}

function renderCase(c, variant) {
  if (c.sized) {
    const gcls = variant === 'after' ? (c.afterGroup ?? c.group) : c.group
    const items = c.labels.map((t, i) =>
      sizedItem(c, cn(c.item, variant === 'after' ? c.afterItem : ''), t, i),
    ).join('')
    const head =
      `<h2 class="mt-6 mb-1 text-xs font-mono text-gray-500" data-case="${c.id}">` +
      `${esc(c.id)} — ${esc(c.site)}</h2>`
    // A table-cell has to sit in a real table, or the browser wraps it in an
    // anonymous one whose layout is not the one the app ships.
    if (c.tag === 'th' || c.tag === 'td') {
      return (
        head +
        `<table data-group="${c.id}" class="${gcls}"><tbody><tr>${items}</tr></tbody></table>`
      )
    }
    return head + `<div data-group="${c.id}" class="${gcls}">${items}</div>`
  }
  const head =
    `<h2 class="mt-6 mb-1 text-xs font-mono text-gray-500" data-case="${c.id}">` +
    `${esc(c.id)} — ${esc(c.site)}</h2>`

  if (c.table) {
    // R / W pairs in adjacent cells, or a select column ahead of a data column.
    const cells = []
    for (let i = 0; i < c.n; i++) {
      cells.push(`<td class="${c.cell}">${renderOne(c, variant, i)}</td>`)
      if (c.selectCol) cells.push(`<td class="px-3 py-2 text-sm">Detachment ${i}</td>`)
    }
    const rows = c.selectCol
      ? cells.map((_, i) => i).filter((i) => i % 2 === 0)
          .map((i) => `<tr class="border-b">${cells[i]}${cells[i + 1]}</tr>`).join('')
      : `<tr class="border-b">${cells.join('')}</tr>`
    return (
      head +
      `<div class="rounded-lg border overflow-x-auto"><table class="w-full text-sm">` +
      `<tbody>${rows}</tbody></table></div>`
    )
  }

  if (c.card) {
    const cards = []
    for (let i = 0; i < c.n; i++) {
      cards.push(
        `<div class="${c.card}">${renderOne(c, variant, i)}` +
          `<div class="min-w-0 flex-1"><div class="text-sm font-semibold">${c.text}</div>` +
          `<div class="text-xs text-gray-500">12.4 km · ~28 min</div></div></div>`,
      )
    }
    return head + `<div class="${c.container}">${cards.join('')}</div>`
  }

  const items = []
  if (c.neighbours) items.push(`<input data-neighbour="${c.id}:above" class="${c.neighbours}" value="Above" />`)
  for (let i = 0; i < c.n; i++) items.push(renderOne(c, variant, i))
  if (c.neighbours) items.push(`<input data-neighbour="${c.id}:below" class="${c.neighbours}" value="Below" />`)
  return head + `<div class="${c.container}">${items.join('')}</div>`
}

export function buildHtml(variant) {
  const body = [...CASES, ...SIZED_CASES]
    .map((c) => renderCase(c, variant)).join('\n')
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>tap call-site harness — ${variant}</title>
<link rel="stylesheet" href="./app.css">
</head>
<body class="bg-white text-foreground">
<!-- SENTINEL. \`min-h-[43px]\` appears nowhere else in the repo, so it is in the
     compiled sheet if and only if Tailwind scanned THIS directory. Every other
     class here also exists in app source, so asserting on one of those would
     pass even when the harness itself is invisible to the scanner — which is
     the failure #1012 lost a run to. run.mjs throws if the rule is missing. -->
<div class="min-h-[43px] hidden" data-sentinel></div>
<main class="mx-auto">${body}</main>
<script>
  // Count activations per control so a label-forwarded click can be proven to
  // fire exactly ONCE (a wrapping <label> that double-toggles is the silent
  // regression this restructure could ship).
  window.__hits = {}
  for (const b of document.querySelectorAll('[data-probe]')) {
    b.addEventListener('click', () => {
      const k = b.dataset.probe
      window.__hits[k] = (window.__hits[k] || 0) + 1
      const on = b.getAttribute('aria-checked') === 'true'
      b.setAttribute('aria-checked', on ? 'false' : 'true')
    })
  }
</script>
</body></html>`
}

if (import.meta.url === `file://${process.argv[1]}`) {
  mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(join(OUT_DIR, 'before.html'), buildHtml('before'))
  writeFileSync(join(OUT_DIR, 'after.html'), buildHtml('after'))
  console.log('wrote', OUT_DIR)
}
