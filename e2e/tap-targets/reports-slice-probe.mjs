/**
 * The seven shapes in the `components/reports` Tier C slice whose answer is not
 * obvious from the class string — each built from the strings the files
 * actually ship, and each measured with its REJECTED alternative alongside, so
 * "we picked this one" is a measurement and not a preference.
 *
 *  1. **DtrPivotTable's date `<td>`** — the DMC pivot's editable cell, one per
 *     date in a column the table sizes at 46px (`200 + dates.length * 46`).
 *     The slice sizes it with `TAP_CELL_MD` (`h-11`) rather than exempting it
 *     the way #1027 exempted `demand/DemandTable`'s column grid, on the
 *     argument that a 44px cell TILES inside a 46px column instead of
 *     overlapping its neighbours. That argument is worth nothing unless the
 *     column really does stay 46px, so assert the table's scrollWidth is
 *     unchanged — and assert the `TAP_MD` spelling really is the no-op #1027
 *     measured (29px before AND after), because a rejected alternative that
 *     turns out to work is a bad reason.
 *
 *  2. **DtrPivotTable's SA header `<td colSpan>`** — the full-width band, the
 *     other half of #1027's "in the column grid ⇒ exempt; spanning the whole
 *     table ⇒ sized" line.
 *
 *  3. **ManhoursDeviationView's SA subtotal `<tr>`** — a row whose FIRST child
 *     is a `<th>` and whose remaining children are `<td>`s. `TAP_ROW_MD` spells
 *     its floor `[&>td]:h-11`, which never touches that `<th>`; the row is
 *     supposed to reach 44px anyway because a table row is as tall as its
 *     tallest cell. Measure that, and measure that `TAP_MD` on the `<tr>` does
 *     nothing (min-height on a table-row is advisory).
 *
 *  4. **A filter `<select>` with no height of its own** — `px-3 py-2 text-base
 *     md:text-sm`, the spelling most of this slice's 27 selects use. Confirms
 *     reference_webkit_select_ignores_min_height on this exact string, and
 *     sharpens it: with no `h-*` of its own the select is ALREADY 23px in
 *     WebKit — the padding is discarded before the fix, not by it — so the
 *     `TAP_MD` arm is a pure no-op at 23px, and only `TAP_SELECT_MD`'s `h-11`
 *     reaches 44.
 *
 *  5. **InspectionDashboard's round count badge** — `w-8 h-8 rounded-full`.
 *     `TAP_MD` alone grows only the height, so the circle becomes a 32x44
 *     OVAL; `TAP_ICON_MD` keeps it round. Also measures the non-interactive
 *     `<span>` twin beside it, which must be given the same box or the column
 *     shows two different circle sizes on a phone.
 *
 *  6. **EditableTimeCell's `w-full h-full` button in a `p-0` `<td>`** — the
 *     one control in the slice whose height is inherited from its cell rather
 *     than from its own padding.
 *
 *  7. **The ✕ close button** — the slice's only non-anchor, non-new-<label>
 *     class gain: `TAP_ICON_MD` plus the codebase's icon-button spelling
 *     `inline-flex items-center justify-center`. A <button> needs nothing but
 *     the constant (#1039), so the extra words have to be shown to cost
 *     nothing — measured identical to `TAP_ICON_MD` alone at both widths.
 *
 * Every case is measured at 390 AND 1024, and the 1024 numbers are asserted
 * byte-identical to pristine, which is what the `md:` half of each constant is
 * for.
 *
 * Run: node e2e/tap-targets/reports-slice-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'
const TAP_ICON_MD = 'min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 touch-manipulation'
const TAP_CELL_MD = 'touch-manipulation h-11 md:h-auto'
const TAP_ROW_MD = 'touch-manipulation [&>td]:h-11 md:[&>td]:h-auto'
const TAP_SELECT_MD = 'h-11 md:h-9 touch-manipulation'

// ---- 1 + 2. the DMC pivot, verbatim from DtrPivotTable.tsx ----------------
const DATE_TD = 'text-center py-2 font-mono font-medium cursor-pointer hover:brightness-95 relative'
const SA_TD = 'sticky left-0 z-20 bg-slate-700 text-white px-4 py-2 text-xs font-bold cursor-pointer hover:bg-slate-600'
const DATES = 14
const pivot = (id, dateCls, saCls) => `
<div id="${id}-wrap" class="rounded-xl border border-gray-200 bg-white overflow-hidden">
 <div id="${id}-scroll" style="overflow:auto">
  <table id="${id}" class="text-xs border-collapse w-full" style="min-width:${200 + DATES * 46}px">
    <thead><tr style="background:#0F172A" class="text-white">
      <th class="text-left px-3 py-2.5 font-semibold whitespace-nowrap sticky left-0 z-10" style="background:#0F172A;min-width:200px">Branch / Guard</th>
      ${Array.from({ length: DATES }, (_, i) => `<th class="text-center px-1 py-2.5 font-semibold" style="background:#0F172A">${i + 1}</th>`).join('')}
    </tr></thead>
    <tbody>
      <tr class="border-t-4 border-slate-400"><td id="${id}-sa" colspan="${DATES + 1}" class="${saCls}">▼ SA: DELA CRUZ</td></tr>
      <tr><td class="px-3 py-2 sticky left-0 bg-white">CRUZ, JUAN M.</td>
        ${Array.from({ length: DATES }, (_, i) => `<td ${i === 0 ? `id="${id}-cell"` : ''} class="${dateCls}">8</td>`).join('')}
      </tr>
      <tr><td class="px-3 py-2 sticky left-0 bg-white">REYES, ANA B.</td>
        ${Array.from({ length: DATES }, (_, i) => `<td ${i === 0 ? `id="${id}-cell2"` : ''} class="${dateCls}">D</td>`).join('')}
      </tr>
    </tbody>
  </table>
 </div>
</div>`

// ---- 3. the manhour SA subtotal row, verbatim from ManhoursDeviationView --
const SA_TR = 'bg-slate-100 cursor-pointer hover:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500'
const manhour = (id, trCls) => `
<div style="overflow:auto" class="overscroll-contain">
  <table class="min-w-full text-[13px]" style="border-collapse:separate;border-spacing:0">
    <tbody>
      <tr id="${id}" class="${trCls}" tabindex="0">
        <th scope="row" id="${id}-th" class="sticky left-0 z-20 bg-slate-100 px-3 py-2 text-left text-[11px] font-bold text-slate-800 uppercase whitespace-nowrap border-y border-slate-200 min-w-[240px]">SA · DELA CRUZ (4)</th>
        <td id="${id}-td" class="px-3 py-2 text-right tabular-nums font-semibold text-slate-800 border-y border-slate-200 bg-slate-200/60">12.0</td>
        <td class="px-3 py-2 text-right tabular-nums font-semibold text-slate-800 border-y border-slate-200 bg-slate-200/60">96.0</td>
      </tr>
    </tbody>
  </table>
</div>`

// ---- 4. a filter select with no height of its own -------------------------
const SELECT_BASE = 'px-3 py-2 rounded-lg border border-gray-300 text-base md:text-sm'
const sel = (id, cls) => `<select id="${id}" class="${cls}"><option>All Security Assistants</option></select>`

// ---- 5. the round count badge --------------------------------------------
const BADGE_BASE = 'inline-flex items-center justify-center text-sm font-bold w-8 h-8 rounded-full bg-blue-100 text-blue-700'
const badge = (id, cls, spanCls) => `
<table class="w-full text-sm"><tbody><tr>
  <td class="px-4 py-3 text-center"><button id="${id}" class="${cls}">3</button></td>
  <td class="px-4 py-3 text-center"><span id="${id}-twin" class="${spanCls}">0</span></td>
</tr></tbody></table>`

// ---- 7. the ✕ close button: TAP_ICON_MD + inline-flex, inside a flex row ---
// The one class gain in the slice that is not an anchor box or a new <label>.
// A `<button>` needs nothing but the constant (#1039), so `inline-flex
// items-center justify-center` here is the codebase's TAP_ICON_* icon-button
// idiom rather than a requirement — and it is a display change that is NOT
// breakpointed, so it has to be shown to cost nothing at 1024. The button is
// an in-flow FLEX CHILD, where `inline-flex` blockifies to `flex` and
// `inline-block` blockifies to `block`; measure that a single-glyph button
// lands identically either way.
const CLOSE_BASE = 'rounded-lg px-2 py-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700'
const closeRow = (id, cls) => `
<div class="flex items-start justify-between gap-3 border-b border-gray-200 px-5 py-3">
  <div class="min-w-0"><h3 class="text-base font-semibold text-gray-900">Email preview</h3></div>
  <div class="flex flex-shrink-0 items-center gap-2">
    <div class="flex rounded-lg border border-gray-300 p-0.5">
      <button id="${id}-sib" class="rounded px-2.5 py-1 text-xs font-medium ${TAP_MD}">phone</button>
    </div>
    <button id="${id}" class="${cls}">✕</button>
  </div>
</div>`

// ---- 6. EditableTimeCell -------------------------------------------------
const TIME_BTN = 'w-full h-full px-3 py-2 inline-flex items-center justify-center gap-1.5 text-center tabular-nums text-slate-700 whitespace-nowrap'
const timeCell = (id, cls) => `
<table class="min-w-full text-[13px]"><tbody><tr class="group">
  <td class="px-4 py-2 min-w-[240px]">Alpha Detachment</td>
  <td class="p-0 bg-blue-50/20 border-b border-slate-100"><button id="${id}" class="${cls}">10:00 AM – 10:00 PM</button></td>
</tr></tbody></table>`

const dir = 'e2e/tap-targets/rs-probe'
mkdirSync(dir, { recursive: true })
writeFileSync(
  join(dir, 'rs.html'),
  `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./rs.css"></head><body style="margin:0">
${pivot('piv-pristine', DATE_TD, SA_TD)}
${pivot('piv-shipped', `${DATE_TD} ${TAP_CELL_MD}`, `${SA_TD} ${TAP_CELL_MD}`)}
${pivot('piv-rejected', `${DATE_TD} ${TAP_MD}`, `${SA_TD} ${TAP_MD}`)}
${manhour('mh-pristine', SA_TR)}
${manhour('mh-shipped', `${SA_TR} ${TAP_ROW_MD}`)}
${manhour('mh-rejected', `${SA_TR} ${TAP_MD}`)}
<div class="p-2">
  ${sel('sel-pristine', SELECT_BASE)}
  ${sel('sel-shipped', `${SELECT_BASE} ${TAP_SELECT_MD}`)}
  ${sel('sel-rejected', `${SELECT_BASE} ${TAP_MD}`)}
</div>
${badge('bdg-pristine', BADGE_BASE, BADGE_BASE)}
${badge('bdg-rejected', `${BADGE_BASE} ${TAP_MD}`, BADGE_BASE)}
${badge('bdg-shipped', `${BADGE_BASE} ${TAP_ICON_MD}`, `${BADGE_BASE} ${TAP_ICON_MD}`)}
${timeCell('tc-pristine', TIME_BTN)}
${timeCell('tc-shipped', `${TIME_BTN} ${TAP_MD}`)}
${closeRow('cls-pristine', CLOSE_BASE)}
${closeRow('cls-shipped', `${CLOSE_BASE} inline-flex items-center justify-center ${TAP_ICON_MD}`)}
${closeRow('cls-nobox', `${CLOSE_BASE} ${TAP_ICON_MD}`)}
</body></html>`,
)
writeFileSync(join(dir, 'rs-in.css'), '@import "tailwindcss";\n@source "./rs.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'rs-in.css')} -o ${join(dir, 'rs.css')}`, { stdio: 'pipe' })
const css = readFileSync(join(dir, 'rs.css'), 'utf8')
// Self-test the sheet before believing any number: a class Tailwind never
// emitted measures exactly like a class that had no effect.
for (const needle of [/min-height:\s*44px/, /min-width:\s*44px/, /height:\s*calc\(var\(--spacing\)\s*\*\s*11\)/, /touch-action/]) {
  if (!needle.test(css)) {
    console.error(`✖ compiled sheet is missing ${needle} — the probe would measure nothing`)
    process.exit(1)
  }
}

const browser = await webkit.launch()
const R = {}
for (const width of [390, 1024]) {
  const page = await browser.newPage({ viewport: { width, height: 3000 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/rs.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  if (cw !== width) { console.error(`✖ clientWidth ${cw} != ${width} — no viewport meta`); process.exit(1) }
  R[width] = await page.evaluate(() => {
    const b = (id) => {
      const el = document.getElementById(id)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { w: +r.width.toFixed(2), h: +r.height.toFixed(2) }
    }
    const pivotOf = (id) => {
      const t = document.getElementById(id)
      const sc = document.getElementById(id + '-scroll')
      return {
        cell: b(id + '-cell'), sa: b(id + '-sa'),
        tableW: +t.getBoundingClientRect().width.toFixed(2),
        tableH: +t.getBoundingClientRect().height.toFixed(2),
        scrollW: sc.scrollWidth, clientW: sc.clientWidth,
      }
    }
    const rowOf = (id) => {
      const tr = document.getElementById(id)
      return { row: +tr.getBoundingClientRect().height.toFixed(2), th: b(id + '-th'), td: b(id + '-td') }
    }
    return {
      pivPristine: pivotOf('piv-pristine'), pivShipped: pivotOf('piv-shipped'), pivRejected: pivotOf('piv-rejected'),
      mhPristine: rowOf('mh-pristine'), mhShipped: rowOf('mh-shipped'), mhRejected: rowOf('mh-rejected'),
      selPristine: b('sel-pristine'), selShipped: b('sel-shipped'), selRejected: b('sel-rejected'),
      bdgPristine: b('bdg-pristine'), bdgRejected: b('bdg-rejected'), bdgShipped: b('bdg-shipped'),
      twinPristine: b('bdg-pristine-twin'), twinRejected: b('bdg-rejected-twin'), twinShipped: b('bdg-shipped-twin'),
      tcPristine: b('tc-pristine'), tcShipped: b('tc-shipped'),
      clsPristine: b('cls-pristine'), clsShipped: b('cls-shipped'), clsNobox: b('cls-nobox'),
      clsGlyph: (() => { const e = document.getElementById('cls-shipped'); const n = document.getElementById('cls-nobox'); const r = e.getBoundingClientRect(); const rn = n.getBoundingClientRect(); return { shippedDisp: getComputedStyle(e).display, noboxDisp: getComputedStyle(n).display, dx: +(r.x - rn.x).toFixed(2), dy: +(r.y - rn.y).toFixed(2) } })(),
      docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth,
    }
  })
  await page.close()
}
await browser.close()

const ok = (x) => (x ? '✔' : '✖ FAIL')
for (const w of [390, 1024]) {
  const r = R[w]
  console.log(`\n  ===== ${w}px =====`)
  console.log(`  pivot date <td>   pristine ${r.pivPristine.cell.w}x${r.pivPristine.cell.h}   SHIPPED ${r.pivShipped.cell.w}x${r.pivShipped.cell.h}   rejected(TAP_MD) ${r.pivRejected.cell.w}x${r.pivRejected.cell.h}`)
  console.log(`  pivot SA band     pristine ${r.pivPristine.sa.h}px   SHIPPED ${r.pivShipped.sa.h}px   rejected ${r.pivRejected.sa.h}px`)
  console.log(`  pivot table       pristine ${r.pivPristine.tableW}w/${r.pivPristine.tableH}h scroll ${r.pivPristine.scrollW}   SHIPPED ${r.pivShipped.tableW}w/${r.pivShipped.tableH}h scroll ${r.pivShipped.scrollW}`)
  console.log(`  manhour SA <tr>   pristine ${r.mhPristine.row}px   SHIPPED ${r.mhShipped.row}px (th ${r.mhShipped.th.h})   rejected(TAP_MD) ${r.mhRejected.row}px`)
  console.log(`  filter <select>   pristine ${r.selPristine.h}px   SHIPPED ${r.selShipped.h}px   rejected(TAP_MD) ${r.selRejected.h}px`)
  console.log(`  round badge       pristine ${r.bdgPristine.w}x${r.bdgPristine.h}   SHIPPED ${r.bdgShipped.w}x${r.bdgShipped.h}   rejected(TAP_MD) ${r.bdgRejected.w}x${r.bdgRejected.h}`)
  console.log(`  badge twin <span> pristine ${r.twinPristine.w}x${r.twinPristine.h}   SHIPPED ${r.twinShipped.w}x${r.twinShipped.h}`)
  console.log(`  EditableTimeCell  pristine ${r.tcPristine.h}px   SHIPPED ${r.tcShipped.h}px`)
  console.log(`  close ✕ button    pristine ${r.clsPristine.w}x${r.clsPristine.h}   SHIPPED ${r.clsShipped.w}x${r.clsShipped.h} (${r.clsGlyph.shippedDisp})   no-box arm ${r.clsNobox.w}x${r.clsNobox.h} (${r.clsGlyph.noboxDisp})`)
}

const p = R[390], d = R[1024]
console.log('\n  --- the calls this slice made ---')
console.log(`  ${ok(p.pivShipped.cell.h >= 44)} pivot date cell reaches 44px on a phone (${p.pivShipped.cell.h}px, from ${p.pivPristine.cell.h}px)`)
console.log(`  ${ok(Math.abs(p.pivRejected.cell.h - p.pivPristine.cell.h) < 0.5)} REJECTED TAP_MD on the same <td> really is a NO-OP (${p.pivRejected.cell.h}px vs ${p.pivPristine.cell.h}px)`)
console.log(`  ${ok(p.pivShipped.scrollW === p.pivPristine.scrollW)} the 46px column is unchanged — table scrollWidth ${p.pivShipped.scrollW} vs ${p.pivPristine.scrollW}`)
console.log(`  ${ok(p.pivShipped.sa.h >= 44)} pivot SA band reaches 44px (${p.pivShipped.sa.h}px, from ${p.pivPristine.sa.h}px)`)
console.log(`  ${ok(p.mhShipped.row >= 44)} manhour SA row reaches 44px through its <td>s (${p.mhShipped.row}px, from ${p.mhPristine.row}px)`)
console.log(`  ${ok(p.mhShipped.th.h >= 44)} …and the <th> the constant never names stretches with it (${p.mhShipped.th.h}px)`)
console.log(`  ${ok(Math.abs(p.mhRejected.row - p.mhPristine.row) < 0.5)} REJECTED TAP_MD on the <tr> really is a NO-OP (${p.mhRejected.row}px vs ${p.mhPristine.row}px)`)
console.log(`  ${ok(p.selShipped.h >= 44)} select reaches 44px with TAP_SELECT_MD (${p.selShipped.h}px, from ${p.selPristine.h}px)`)
console.log(`  ${ok(p.selRejected.h <= p.selPristine.h + 0.5)} REJECTED TAP_MD does NOTHING to the select — WebKit already gives a padding-only <select> 23px (${p.selRejected.h}px vs ${p.selPristine.h}px)`)
console.log(`  ${ok(p.bdgShipped.w >= 44 && p.bdgShipped.h >= 44 && Math.abs(p.bdgShipped.w - p.bdgShipped.h) < 0.5)} round badge stays ROUND at 44px with TAP_ICON_MD (${p.bdgShipped.w}x${p.bdgShipped.h})`)
console.log(`  ${ok(Math.abs(p.bdgRejected.w - p.bdgRejected.h) > 4)} REJECTED TAP_MD really does make it an OVAL (${p.bdgRejected.w}x${p.bdgRejected.h})`)
console.log(`  ${ok(Math.abs(p.twinShipped.h - p.bdgShipped.h) < 0.5)} the non-interactive twin matches the sized badge (${p.twinShipped.h}px vs ${p.bdgShipped.h}px)`)
console.log(`  ${ok(p.tcShipped.h >= 44)} EditableTimeCell button reaches 44px (${p.tcShipped.h}px, from ${p.tcPristine.h}px)`)
console.log(`  ${ok(p.clsShipped.h >= 44)} close ✕ button reaches 44px (${p.clsShipped.h}px, from ${p.clsPristine.h}px)`)
console.log(`  ${ok(Math.abs(p.clsShipped.h - p.clsNobox.h) < 0.5 && Math.abs(p.clsShipped.w - p.clsNobox.w) < 0.5)} …and its `+"`"+`inline-flex items-center justify-center`+"`"+` is a measured NO-OP — identical to TAP_ICON_MD alone (${p.clsShipped.w}x${p.clsShipped.h} vs ${p.clsNobox.w}x${p.clsNobox.h}, display ${p.clsGlyph.shippedDisp} vs ${p.clsGlyph.noboxDisp})`)
console.log('\n  --- desktop parity at 1024 (every constant reverts) ---')
const pairs = [
  ['pivot date cell', d.pivPristine.cell.h, d.pivShipped.cell.h],
  ['pivot SA band', d.pivPristine.sa.h, d.pivShipped.sa.h],
  ['pivot table height', d.pivPristine.tableH, d.pivShipped.tableH],
  ['manhour SA row', d.mhPristine.row, d.mhShipped.row],
  ['round badge w', d.bdgPristine.w, d.bdgShipped.w],
  ['round badge h', d.bdgPristine.h, d.bdgShipped.h],
  ['badge twin h', d.twinPristine.h, d.twinShipped.h],
  ['EditableTimeCell', d.tcPristine.h, d.tcShipped.h],
  ['close ✕ button w', d.clsPristine.w, d.clsShipped.w],
  ['close ✕ button h', d.clsPristine.h, d.clsShipped.h],
]
for (const [name, a, b] of pairs) console.log(`  ${ok(Math.abs(a - b) < 0.5)} ${name}: ${a} -> ${b}`)
console.log(`  ~ select is the KNOWN accepted desktop trade (#1029 native-select-no-height): ${d.selPristine.h} -> ${d.selShipped.h}`)
