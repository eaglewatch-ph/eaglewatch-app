/**
 * The shapes in the `components/movements` + `components/guard-requests` slice
 * whose answer is not obvious from the class string — each built from the
 * strings the files actually ship, and each measured WITH ITS REJECTED
 * ALTERNATIVE alongside, so "we picked this one" is a measurement rather than a
 * preference (#1103's rule, and #1116's mirror of it: when the rejected option
 * measures harmless, suspect the fixture before believing the result).
 *
 *  1. **The three full-width CTA anchors** in `MovementDetailsBody.tsx`
 *     (`Open Full Editor` / `Print …` / `View DMC`) — `w-full text-center px-4
 *     py-2` inside a `flex flex-col gap-2` column. They are flex CHILDREN, so
 *     `block` is the identity and `inline-flex` would be a real change — but
 *     #1039 measured that a `display:block` anchor honours the floor and then
 *     TOP-ALIGNS its label, which on a coloured button is visible. Measure the
 *     label's own y-offset inside the box for `block` (shipped) against
 *     `flex items-center justify-center`, and decide on the number.
 *
 *  2. **The shared `Attachment` anchor** — one component, ~15 call sites, 14 of
 *     them the lone child of a plain `<div>` and one inside an `inline-flex`
 *     row. That is the case the per-site anchor rule cannot answer, so measure
 *     BOTH parents with the one class string.
 *
 *  3. **The `inline-block` CTA** (`Create Assignment Order →`) — `inline-block`
 *     honours min-height, so the constant alone reaches 44px; the open question
 *     is again whether the label ends up centred.
 *
 *  4. **The records `<tr onClick>` row-expander** — the slice's two cell/row
 *     targets. `TAP_ROW_MD`'s floor is `[&>td]:h-11`; assert `TAP_MD` on the
 *     same `<tr>` really is the no-op #1112 measured, and that the table's
 *     scrollWidth does not move.
 *
 *  5. **The search bar's absolute Clear ✕** — `absolute right-2 top-1/2
 *     -translate-y-1/2 w-6 h-6` given `TAP_ICON_MD`. A 44x44 box pinned inside
 *     a 44px-tall input is the tightest fit in the slice: assert it neither
 *     overflows its wrapper nor changes the wrapper's scrollWidth, and that the
 *     ✕ glyph itself does not grow (#1035's checkbox-glyph trap, one element
 *     out).
 *
 *  6. **A filter `<select>` with no height of its own** — confirms
 *     TAP_SELECT_MD lands and the rejected `TAP_MD` spelling does nothing.
 *
 *  7. **`ReasonCell`'s `line-clamp-2` `<button>`** — `line-clamp` sets its own
 *     `display:-webkit-box`. #1103 found a clamp is DROPPED by a flex box; the
 *     question here is the other half — does a min-height even apply to a
 *     `-webkit-box`, and does the clamp survive the constant?
 *
 *  8. **The `TAP_SM` conversion** — eleven controls in `guard-requests` were
 *     sized by hand as `min-h-[44px] sm:min-h-0` before this guard opened the
 *     folder. Converting them to the constant must be geometry-NEUTRAL, which
 *     is a claim about three widths, not two: 390 (floor on), 700 (floor OFF —
 *     this is the gap `_SM` leaves that `_MD` would not), 1024.
 *
 * Every case is measured at 390, 700 and 1024; the 1024 numbers are asserted
 * byte-identical to pristine, which is what the `md:` half of each constant is
 * for.
 *
 * Run: node e2e/tap-targets/movements-requests-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'
const TAP_SM = 'min-h-[44px] sm:min-h-0 touch-manipulation'
const TAP_ICON_MD = 'min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 touch-manipulation'
const TAP_ROW_MD = 'touch-manipulation [&>td]:h-11 md:[&>td]:h-auto'
const TAP_SELECT_MD = 'h-11 md:h-9 touch-manipulation'

// ---- 1. the full-width CTA column, verbatim from MovementDetailsBody -------
const CTA = 'w-full text-center text-sm px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700'
const ctaCol = (id, cls) => `
<div class="flex flex-col gap-2 pt-1" style="width:320px">
  <a id="${id}" href="#" class="${cls}"><span id="${id}-lbl">Open Full Editor</span></a>
  <a href="#" class="${cls}">Print Assignment Order</a>
</div>`

// ---- 2. the shared Attachment anchor, in BOTH of its parents --------------
const ATT = 'text-blue-600 hover:underline'
const attach = (id, cls) => `
<div style="width:320px">
  <div class="text-sm text-gray-900">
    <a id="${id}-plain" href="#" class="${cls}"><span id="${id}-plain-lbl">View attachment</span></a>
  </div>
  <div class="inline-flex items-center gap-1 text-sm">
    <span>ATD:</span>
    <a id="${id}-flex" href="#" class="${cls}"><span id="${id}-flex-lbl">View attachment</span></a>
    <span>· filed</span>
  </div>
</div>`

// ---- 3. the inline-block CTA ---------------------------------------------
const IB = 'mt-2 inline-block rounded bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700'
const IB_CLEAN = 'mt-2 rounded bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700'
const ibCta = (id, cls) => `<div style="width:320px"><p class="text-sm">Assignment order not yet created.</p><a id="${id}" href="#" class="${cls}"><span id="${id}-lbl">Create Assignment Order →</span></a></div>`

// ---- 4. the records row-expander, verbatim from RecordsTable --------------
const TR = 'group hover:bg-gray-50 align-top cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500'
const recTable = (id, trCls) => `
<div id="${id}-scroll" class="overflow-x-auto">
  <table class="min-w-full text-sm">
    <thead><tr class="bg-gray-50"><th class="px-3 py-2 text-left text-xs">Date</th><th class="px-3 py-2 text-left text-xs">Guard</th><th class="px-3 py-2 text-left text-xs">Type</th><th class="px-3 py-2 text-left text-xs">Status</th></tr></thead>
    <tbody class="divide-y divide-gray-100">
      <tr id="${id}" class="${trCls}" tabindex="0">
        <td id="${id}-td" class="px-3 py-2 whitespace-nowrap text-xs">2026-09-11</td>
        <td class="px-3 py-2 text-xs">CRUZ, JUAN M.</td>
        <td class="px-3 py-2 text-xs">Assignment Order</td>
        <td class="px-3 py-2 text-xs">Deployed</td>
      </tr>
      <tr class="${trCls}" tabindex="0">
        <td class="px-3 py-2 whitespace-nowrap text-xs">2026-09-10</td>
        <td class="px-3 py-2 text-xs">REYES, ANA B.</td>
        <td class="px-3 py-2 text-xs">Back to Duty</td>
        <td class="px-3 py-2 text-xs">Acknowledged</td>
      </tr>
    </tbody>
  </table>
</div>`

// ---- 5. the search field + its absolute Clear ✕ ---------------------------
const SEARCH_INPUT = 'w-full pl-9 pr-9 py-2 text-base md:text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500'
const CLEAR = 'absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-gray-600'
const searchBar = (id, inputCls, clearCls) => `
<div id="${id}-wrap" class="relative" style="width:280px">
  <input id="${id}-input" type="text" value="Pelarta" class="${inputCls}">
  <button id="${id}-clear" type="button" class="${clearCls}" aria-label="Clear">
    <svg id="${id}-glyph" class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M6 18L18 6M6 6l12 12"/></svg>
  </button>
</div>`

// ---- 6. a filter select with no height of its own -------------------------
const SELECT_BASE = 'w-full px-3 py-2 text-base md:text-sm border border-gray-300 rounded-md bg-white'
const sel = (id, cls) => `<select id="${id}" class="${cls}"><option>All movement types</option></select>`

// ---- 7. ReasonCell's line-clamp-2 button ---------------------------------
const REASON = 'text-left text-xs text-gray-600 max-w-[360px] line-clamp-2 hover:text-gray-900 hover:underline cursor-pointer'
const reason = (id, cls) => `<div style="width:320px"><button id="${id}" type="button" class="${cls}">Guard requested reassignment following the detachment merge; supervisor endorsed on 2026-08-30 and the client confirmed the replacement roster the following week.</button></div>`

// ---- 8. the TAP_SM conversion: hand-rolled string vs the constant ---------
const PILL = 'text-xs rounded-md px-3 py-2 sm:px-2.5 sm:py-1 font-medium text-blue-700 border border-blue-300 bg-white hover:bg-blue-50 inline-flex items-center'
const pill = (id, cls) => `<div style="width:320px"><button id="${id}" type="button" class="${cls}">Revise</button></div>`

const dir = 'e2e/tap-targets/mg-probe'
mkdirSync(dir, { recursive: true })
writeFileSync(
  join(dir, 'mg.html'),
  `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./mg.css"></head><body style="margin:0;padding:8px">
${ctaCol('cta-pristine', CTA)}
${ctaCol('cta-shipped', `${CTA} ${TAP_MD} block`)}
${ctaCol('cta-alt', `${CTA} ${TAP_MD} flex items-center justify-center`)}
${attach('att-pristine', ATT)}
${attach('att-shipped', `${ATT} ${TAP_MD} block`)}
${attach('att-alt', `${ATT} ${TAP_MD} flex items-center`)}
${attach('att-triple', `${ATT} ${TAP_MD} inline-flex items-center md:inline`)}
${ibCta('ib-pristine', IB)}
${ibCta('ib-shipped', `${IB} ${TAP_MD}`)}
${ibCta('ib-alt', `${IB} ${TAP_MD} inline-flex items-center md:inline-block`)}
${ibCta('ib-clean', `${IB_CLEAN} ${TAP_MD} inline-flex items-center md:inline-block`)}
${recTable('tr-pristine', TR)}
${recTable('tr-shipped', `${TR} ${TAP_ROW_MD}`)}
${recTable('tr-rejected', `${TR} ${TAP_MD}`)}
${searchBar('sb-pristine', SEARCH_INPUT, CLEAR)}
${searchBar('sb-shipped', `${SEARCH_INPUT} ${TAP_MD}`, `${CLEAR} ${TAP_ICON_MD}`)}
<div class="p-2" style="width:280px">
  ${sel('sel-pristine', SELECT_BASE)}
  ${sel('sel-shipped', `${SELECT_BASE} ${TAP_SELECT_MD}`)}
  ${sel('sel-rejected', `${SELECT_BASE} ${TAP_MD}`)}
</div>
${reason('rsn-pristine', REASON)}
${reason('rsn-shipped', `${REASON} ${TAP_MD}`)}
${pill('pil-handrolled', `${PILL} min-h-[44px] sm:min-h-0`)}
${pill('pil-constant', `${PILL} ${TAP_SM}`)}
${pill('pil-md', `${PILL} ${TAP_MD}`)}
</body></html>`,
)
writeFileSync(join(dir, 'mg-in.css'), '@import "tailwindcss";\n@source "./mg.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'mg-in.css')} -o ${join(dir, 'mg.css')}`, { stdio: 'pipe' })
const css = readFileSync(join(dir, 'mg.css'), 'utf8')
// Self-test the sheet before believing any number: a class Tailwind never
// emitted measures exactly like a class that had no effect (#1012 trap 1).
for (const needle of [
  /min-height:\s*44px/, /min-width:\s*44px/, /touch-action/,
  /height:\s*calc\(var\(--spacing\)\s*\*\s*11\)/, /-webkit-line-clamp/,
]) {
  if (!needle.test(css)) {
    console.error(`✖ compiled sheet is missing ${needle} — the probe would measure nothing`)
    process.exit(1)
  }
}

const browser = await webkit.launch()
const R = {}
for (const width of [390, 700, 1024]) {
  const page = await browser.newPage({ viewport: { width, height: 4000 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/mg.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  if (cw !== width) { console.error(`✖ clientWidth ${cw} != ${width} — no viewport meta`); process.exit(1) }
  R[width] = await page.evaluate(() => {
    const b = (id) => {
      const el = document.getElementById(id)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { w: +r.width.toFixed(2), h: +r.height.toFixed(2), disp: getComputedStyle(el).display }
    }
    // vertical offset of the label INSIDE its own box — #1039's top-align tell
    const lbl = (id) => {
      const el = document.getElementById(id), l = document.getElementById(id + '-lbl')
      if (!el || !l) return null
      return +(l.getBoundingClientRect().top - el.getBoundingClientRect().top).toFixed(2)
    }
    const tableOf = (id) => {
      const tr = document.getElementById(id), sc = document.getElementById(id + '-scroll')
      return { row: +tr.getBoundingClientRect().height.toFixed(2), td: b(id + '-td'), scrollW: sc.scrollWidth, clientW: sc.clientWidth }
    }
    const searchOf = (id) => {
      const wrap = document.getElementById(id + '-wrap')
      const inp = document.getElementById(id + '-input')
      const btn = document.getElementById(id + '-clear')
      const gl = document.getElementById(id + '-glyph')
      const wr = wrap.getBoundingClientRect(), br = btn.getBoundingClientRect()
      return {
        input: b(id + '-input'), clear: b(id + '-clear'), glyph: b(id + '-glyph'),
        overflowTop: +(wr.top - br.top).toFixed(2),
        overflowBottom: +(br.bottom - wr.bottom).toFixed(2),
        overflowRight: +(br.right - wr.right).toFixed(2),
        wrapScrollW: wrap.scrollWidth, wrapClientW: wrap.clientWidth,
        inputScrollH: inp.scrollHeight,
      }
    }
    const clampOf = (id) => {
      const el = document.getElementById(id)
      const cs = getComputedStyle(el)
      return { ...b(id), clamp: cs.webkitLineClamp, orient: cs.webkitBoxOrient, overflow: cs.overflow, scrollH: el.scrollHeight }
    }
    return {
      ctaPristine: b('cta-pristine'), ctaShipped: b('cta-shipped'), ctaAlt: b('cta-alt'),
      ctaLblPristine: lbl('cta-pristine'), ctaLblShipped: lbl('cta-shipped'), ctaLblAlt: lbl('cta-alt'),
      attPlainP: b('att-pristine-plain'), attPlainS: b('att-shipped-plain'), attPlainA: b('att-alt-plain'),
      attFlexP: b('att-pristine-flex'), attPlainT: b('att-triple-plain'), attFlexT: b('att-triple-flex'), attLblT: lbl('att-triple-plain'), attFlexS: b('att-shipped-flex'), attFlexA: b('att-alt-flex'),
      attLblP: lbl('att-pristine-plain'), attLblS: lbl('att-shipped-plain'), attLblA: lbl('att-alt-plain'),
      ibClean: b('ib-clean'), ibLblClean: lbl('ib-clean'), ibPristine: b('ib-pristine'), ibShipped: b('ib-shipped'), ibAlt: b('ib-alt'),
      ibLblPristine: lbl('ib-pristine'), ibLblShipped: lbl('ib-shipped'), ibLblAlt: lbl('ib-alt'),
      trPristine: tableOf('tr-pristine'), trShipped: tableOf('tr-shipped'), trRejected: tableOf('tr-rejected'),
      sbPristine: searchOf('sb-pristine'), sbShipped: searchOf('sb-shipped'),
      selPristine: b('sel-pristine'), selShipped: b('sel-shipped'), selRejected: b('sel-rejected'),
      rsnPristine: clampOf('rsn-pristine'), rsnShipped: clampOf('rsn-shipped'),
      pilHand: b('pil-handrolled'), pilConst: b('pil-constant'), pilMd: b('pil-md'),
      docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth,
    }
  })
  await page.close()
}
await browser.close()

const ok = (x) => (x ? '✔' : '✖ FAIL')
let fails = 0
const assert = (cond, msg) => { if (!cond) fails++; console.log(`  ${ok(cond)} ${msg}`) }

for (const w of [390, 700, 1024]) {
  const r = R[w]
  console.log(`\n  ===== ${w}px =====`)
  console.log(`  CTA anchor        pristine ${r.ctaPristine.h}px (lbl@${r.ctaLblPristine}, ${r.ctaPristine.disp})   SHIPPED block ${r.ctaShipped.h}px (lbl@${r.ctaLblShipped})   alt flex ${r.ctaAlt.h}px (lbl@${r.ctaLblAlt})`)
  console.log(`  Attachment plain  pristine ${r.attPlainP.h}px (lbl@${r.attLblP})   SHIPPED ${r.attPlainS.h}px (lbl@${r.attLblS})   alt ${r.attPlainA.h}px (lbl@${r.attLblA})`)
  console.log(`  Attachment inflex pristine ${r.attFlexP.w}x${r.attFlexP.h} (${r.attFlexP.disp})   SHIPPED ${r.attFlexS.w}x${r.attFlexS.h} (${r.attFlexS.disp})   alt ${r.attFlexA.w}x${r.attFlexA.h} (${r.attFlexA.disp})`)
  console.log(`  Attachment TRIPLE plain ${r.attPlainT.w}x${r.attPlainT.h} (lbl@${r.attLblT}, ${r.attPlainT.disp})   flex-parent ${r.attFlexT.w}x${r.attFlexT.h} (${r.attFlexT.disp})`)
  console.log(`  inline-block CTA  pristine ${r.ibPristine.h}px (lbl@${r.ibLblPristine})   SHIPPED ${r.ibShipped.h}px (lbl@${r.ibLblShipped})   alt ${r.ibAlt.h}px (lbl@${r.ibLblAlt})   CLEAN ${r.ibClean.h}px (lbl@${r.ibLblClean}, ${r.ibClean.disp})`)
  console.log(`  records <tr>      pristine ${r.trPristine.row}px   SHIPPED ${r.trShipped.row}px (td ${r.trShipped.td.h})   rejected(TAP_MD) ${r.trRejected.row}px   scrollW ${r.trPristine.scrollW}->${r.trShipped.scrollW}`)
  console.log(`  search ✕          pristine ${r.sbPristine.clear.w}x${r.sbPristine.clear.h}   SHIPPED ${r.sbShipped.clear.w}x${r.sbShipped.clear.h}   glyph ${r.sbPristine.glyph.w}x${r.sbPristine.glyph.h} -> ${r.sbShipped.glyph.w}x${r.sbShipped.glyph.h}   overhang T${r.sbShipped.overflowTop}/B${r.sbShipped.overflowBottom}/R${r.sbShipped.overflowRight}`)
  console.log(`  filter <select>   pristine ${r.selPristine.h}px   SHIPPED ${r.selShipped.h}px   rejected(TAP_MD) ${r.selRejected.h}px`)
  console.log(`  line-clamp-2 btn  pristine ${r.rsnPristine.h}px (clamp ${r.rsnPristine.clamp}, ${r.rsnPristine.disp})   SHIPPED ${r.rsnShipped.h}px (clamp ${r.rsnShipped.clamp}, ${r.rsnShipped.disp})`)
  console.log(`  TAP_SM pill       hand-rolled ${r.pilHand.h}px   constant ${r.pilConst.h}px   [_MD for comparison ${r.pilMd.h}px]`)
}

const p = R[390], m = R[700], d = R[1024]
console.log('\n  --- the calls this slice made (390px) ---')
assert(p.ctaShipped.h >= 44, `full-width CTA reaches 44px (${p.ctaShipped.h}px, from ${p.ctaPristine.h}px)`)
assert(p.ctaShipped.disp === 'block', `…as a block box, the identity for a flex child (display ${p.ctaShipped.disp})`)
assert(p.trShipped.row >= 44, `records <tr> reaches 44px through its <td>s (${p.trShipped.row}px, from ${p.trPristine.row}px)`)
assert(Math.abs(p.trRejected.row - p.trPristine.row) < 0.5, `REJECTED TAP_MD on the <tr> really is a NO-OP (${p.trRejected.row}px vs ${p.trPristine.row}px)`)
assert(p.trShipped.scrollW === p.trPristine.scrollW, `…and the table's scrollWidth is unchanged (${p.trShipped.scrollW})`)
assert(p.sbShipped.clear.w >= 44 && p.sbShipped.clear.h >= 44, `search ✕ reaches 44x44 (${p.sbShipped.clear.w}x${p.sbShipped.clear.h}, from ${p.sbPristine.clear.w}x${p.sbPristine.clear.h})`)
assert(Math.abs(p.sbShipped.glyph.h - p.sbPristine.glyph.h) < 0.5 && Math.abs(p.sbShipped.glyph.w - p.sbPristine.glyph.w) < 0.5, `…and the ✕ GLYPH itself does not grow (${p.sbShipped.glyph.w}x${p.sbShipped.glyph.h})`)
assert(p.sbShipped.overflowTop <= 0.5 && p.sbShipped.overflowBottom <= 0.5 && p.sbShipped.overflowRight <= 0.5, `…and the 44px box does not overhang the search wrapper (T${p.sbShipped.overflowTop}/B${p.sbShipped.overflowBottom}/R${p.sbShipped.overflowRight})`)
assert(p.sbShipped.wrapScrollW === p.sbPristine.wrapScrollW, `…nor widen it (scrollW ${p.sbShipped.wrapScrollW})`)
assert(p.selShipped.h >= 44, `select reaches 44px with TAP_SELECT_MD (${p.selShipped.h}px, from ${p.selPristine.h}px)`)
assert(p.selRejected.h <= p.selPristine.h + 0.5, `REJECTED TAP_MD does NOTHING to the select (${p.selRejected.h}px vs ${p.selPristine.h}px)`)
assert(p.rsnShipped.h >= 44, `line-clamp-2 button reaches 44px — min-height DOES apply to a -webkit-box (${p.rsnShipped.h}px, from ${p.rsnPristine.h}px)`)
assert(p.rsnShipped.clamp === p.rsnPristine.clamp && p.rsnShipped.disp === p.rsnPristine.disp, `…and the clamp survives the constant (${p.rsnShipped.clamp}, ${p.rsnShipped.disp})`)
assert(p.attPlainT.h >= 44 && p.attFlexT.h >= 44, `shared Attachment: the TRIPLE reaches 44px in BOTH of its parents (plain ${p.attPlainT.h}px, inline-flex ${p.attFlexT.h}px)`)
assert(Math.abs(d.attPlainP.h - d.attPlainS.h) > 1, `…and the REJECTED bare \`block\` is why: it works on the phone but moves DESKTOP on the 14 non-flex call sites (${d.attPlainP.h} -> ${d.attPlainS.h}px at 1024)`)
assert(p.ibLblClean > p.ibLblShipped, `the inline-block CTA's label is CENTRED by \`inline-flex items-center md:inline-block\` where the constant alone top-aligns it (lbl@${p.ibLblClean} vs lbl@${p.ibLblShipped})`)
assert(Math.abs(p.pilConst.h - p.pilHand.h) < 0.5, `TAP_SM is geometry-identical to the hand-rolled string it replaces (${p.pilConst.h}px vs ${p.pilHand.h}px)`)

console.log('\n  --- 700px: the gap _SM leaves and _MD would not ---')
assert(Math.abs(m.pilConst.h - m.pilHand.h) < 0.5, `the conversion is still geometry-neutral at 700px (${m.pilConst.h}px vs ${m.pilHand.h}px)`)
console.log(`  ~ and this is the open question for the owner: at 700px the list is STILL in card view (useTableView switches at 767px) but a _SM control has already reverted — ${m.pilConst.h}px, where _MD would hold ${m.pilMd.h}px.`)
assert(m.trShipped.row >= 44, `the records <tr> floor still holds at 700px (${m.trShipped.row}px) — _MD, so it reverts at 768`)

console.log('\n  --- desktop parity at 1024 (every constant reverts) ---')
const pairs = [
  ['full-width CTA', d.ctaPristine.h, d.ctaShipped.h],
  ['CTA label offset', d.ctaLblPristine, d.ctaLblShipped],
  ['Attachment TRIPLE (plain parent)', d.attPlainP.h, d.attPlainT.h],
  ['Attachment TRIPLE (inline-flex parent) w', d.attFlexP.w, d.attFlexT.w],
  ['Attachment TRIPLE (inline-flex parent) h', d.attFlexP.h, d.attFlexT.h],
  ['inline-block CTA, clean spelling', d.ibPristine.h, d.ibClean.h],
  ['inline-block CTA, clean spelling: label offset', d.ibLblPristine, d.ibLblClean],
  ['Attachment (inline-flex parent) w', d.attFlexP.w, d.attFlexS.w],
  ['Attachment (inline-flex parent) h', d.attFlexP.h, d.attFlexS.h],
  ['inline-block CTA', d.ibPristine.h, d.ibShipped.h],
  ['inline-block CTA label offset', d.ibLblPristine, d.ibLblShipped],
  ['records <tr>', d.trPristine.row, d.trShipped.row],
  ['records table scrollW', d.trPristine.scrollW, d.trShipped.scrollW],
  ['search ✕ w', d.sbPristine.clear.w, d.sbShipped.clear.w],
  ['search ✕ h', d.sbPristine.clear.h, d.sbShipped.clear.h],
  ['search input h', d.sbPristine.input.h, d.sbShipped.input.h],
  ['line-clamp-2 button', d.rsnPristine.h, d.rsnShipped.h],
  ['TAP_SM pill', d.pilHand.h, d.pilConst.h],
]
for (const [name, a, b] of pairs) assert(Math.abs(a - b) < 0.5, `${name}: ${a} -> ${b}`)
console.log(`  ~ select is the KNOWN accepted desktop trade (#1029 native-select-no-height): ${d.selPristine.h} -> ${d.selShipped.h}`)
assert(d.docScrollW <= d.docClientW, `no horizontal overflow at 1024 (scrollW ${d.docScrollW} <= clientW ${d.docClientW})`)
assert(p.docScrollW <= p.docClientW, `no horizontal overflow at 390 (scrollW ${p.docScrollW} <= clientW ${p.docClientW})`)

console.log(`\n${fails === 0 ? '✔ ALL CLEAR' : `✖ ${fails} assertion(s) FAILED`}`)
process.exit(fails === 0 ? 0 : 1)
