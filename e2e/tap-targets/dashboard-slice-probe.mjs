/**
 * The three shapes in the `components/dashboard` slice whose risk is LAYOUT,
 * not reach — built from the class strings the files actually ship, so the
 * numbers are about this code and not about a simplified stand-in.
 *
 *  1. **ExpiryCalendarStrip** — 7 day-cells in a `grid-cols-7` at 390px. The
 *     slice gives its count chips `TAP_MD` (min-HEIGHT) and deliberately NOT
 *     `TAP_ICON_MD`, on the argument that a 44px min-WIDTH would push seven
 *     columns past the viewport. That argument is only worth anything if the
 *     min-height version really does leave `scrollWidth` alone — so assert it,
 *     and assert the `TAP_ICON_MD` version really would have overflowed. A
 *     rejected alternative that turns out to be harmless is a bad reason.
 *
 *  2. **ActivityEventItem** — the title link takes `block` + `TAP_MD` inside a
 *     `flex items-center` span. `block` is forced by `line-clamp-1`, which sets
 *     its own `display`. Measure where the 44px box leaves the label relative
 *     to the "new" dot beside it, and confirm the line clamp still clamps.
 *
 *  3. **AnomalyListPage** — a 44x44 `<label>` inside a `w-10` `<td>`. Measure
 *     what the checkbox column actually costs on a phone, and that it reverts.
 *
 * Every case is measured at 390 AND 1024, and desktop parity is asserted
 * against the pristine class strings.
 *
 * Run: node e2e/tap-targets/dashboard-slice-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'
const TAP_ICON_MD = 'min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 touch-manipulation'

// ---- 1. the expiry strip, verbatim from ExpiryCalendarStrip.tsx ------------
const CHIP_PRISTINE =
  'min-w-[1.5rem] rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ring-1 transition-colors'
const CHIP_SHIPPED = `${CHIP_PRISTINE} ${TAP_MD}`
const CHIP_REJECTED = `${CHIP_PRISTINE} ${TAP_ICON_MD}`
const strip = (id, chipCls) => `
<div id="${id}" class="mt-2">
  <div class="grid grid-cols-7 gap-1">
    ${Array.from({ length: 7 }, (_, i) => `
    <div class="rounded-md border p-1.5 text-center border-gray-100 bg-gray-50/50">
      <div class="text-[10px] text-gray-400">Mon</div>
      <div class="text-[11px] font-medium text-gray-700 mb-1 whitespace-nowrap">Sep ${i + 1}</div>
      <div class="flex flex-col items-center gap-0.5">
        <button class="${chipCls} bg-blue-50 text-blue-700 ring-blue-200" data-chip="${id}">3</button>
        <button class="${chipCls} bg-amber-50 text-amber-700 ring-amber-200">1</button>
      </div>
    </div>`).join('')}
  </div>
</div>`

// ---- 2. the activity row, verbatim from ActivityEventItem.tsx --------------
const TITLE_PRISTINE = 'text-xs font-medium text-gray-800 hover:text-blue-600 line-clamp-1 block'
const TITLE_SHIPPED = `block text-xs font-medium text-gray-800 hover:text-blue-600 line-clamp-1 ${TAP_MD}`
const row = (id, titleCls) => `
<div id="${id}" class="flex items-start justify-between gap-2 min-w-0" style="width:340px">
  <div class="min-w-0 flex-1">
    <span class="flex items-center gap-1.5 min-w-0">
      <span id="${id}-dot" class="h-1.5 w-1.5 rounded-full bg-blue-500 shrink-0"></span>
      <a id="${id}-link" class="${titleCls}" href="#">Movement filed for CRUZ, JUAN M. at Store 149 EDSA — a title long enough to need clamping</a>
    </span>
    <p class="text-[11px] text-gray-400 line-clamp-1 mt-0.5">2 hours ago · deployment</p>
  </div>
  <span class="shrink-0 text-[10px] text-gray-400 tabular-nums mt-0.5">2h</span>
</div>`

// ---- 3. the anomaly table checkbox column ---------------------------------
const cbCell = (id, labelled) => `
<table id="${id}" class="w-full text-sm"><tbody><tr class="border-l-2">
  <td class="px-4 py-3 w-10">${
    labelled
      ? `<label id="${id}-box" class="flex cursor-pointer items-center justify-center ${TAP_ICON_MD}"><input type="checkbox" class="h-4 w-4 rounded border-gray-300"></label>`
      : `<input id="${id}-box" type="checkbox" class="h-4 w-4 rounded border-gray-300">`
  }</td>
  <td class="px-4 py-3 font-medium text-gray-900">Alpha Detachment</td>
  <td class="px-4 py-3 text-gray-500">4 guards · 2 days</td>
</tr></tbody></table>`

const dir = 'e2e/tap-targets/ds-probe'
mkdirSync(dir, { recursive: true })
writeFileSync(
  join(dir, 'ds.html'),
  `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./ds.css"></head><body style="margin:0;overflow-x:hidden">
<div id="strip-pristine-wrap" style="overflow:visible">${strip('strip-pristine', CHIP_PRISTINE)}</div>
<div id="strip-shipped-wrap" style="overflow:visible">${strip('strip-shipped', CHIP_SHIPPED)}</div>
<div id="strip-rejected-wrap" style="overflow:visible">${strip('strip-rejected', CHIP_REJECTED)}</div>
${row('row-pristine', TITLE_PRISTINE)}
${row('row-shipped', TITLE_SHIPPED)}
${cbCell('cb-pristine', false)}
${cbCell('cb-shipped', true)}
</body></html>`,
)
writeFileSync(join(dir, 'ds-in.css'), '@import "tailwindcss";\n@source "./ds.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'ds-in.css')} -o ${join(dir, 'ds.css')}`, {
  stdio: 'pipe',
})
const css = readFileSync(join(dir, 'ds.css'), 'utf8')
for (const needle of [/min-height:\s*44px/, /min-width:\s*44px/, /line-clamp:\s*1/, /grid-template-columns/]) {
  if (!needle.test(css)) {
    console.error(`✖ compiled sheet is missing ${needle} — the probe would measure nothing`)
    process.exit(1)
  }
}

const browser = await webkit.launch()
const R = {}
for (const width of [390, 1024]) {
  const page = await browser.newPage({ viewport: { width, height: 2400 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/ds.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  if (cw !== width) {
    console.error(`✖ clientWidth ${cw} != ${width} — no viewport meta`)
    process.exit(1)
  }
  R[width] = await page.evaluate(() => {
    const box = (id) => {
      const el = document.getElementById(id)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { w: +r.width.toFixed(2), h: +r.height.toFixed(2), x: +r.x.toFixed(1), y: +r.y.toFixed(1) }
    }
    const stripOf = (id) => {
      const el = document.getElementById(id)
      const gridEl = el.firstElementChild
      const cell = gridEl.firstElementChild
      const chip = el.querySelector('button')
      const r = el.getBoundingClientRect()
      const cr = chip.getBoundingClientRect()
      const cellR = cell.getBoundingClientRect()
      const cs = getComputedStyle(cell)
      // Tailwind's `grid-cols-7` is `repeat(7, minmax(0, 1fr))`, so the TRACKS
      // can never be pushed wider by their content — the grid keeps fitting and
      // an oversized chip spills out of its own CELL instead. So the honest
      // measurement is chip-vs-cell-content-box, not grid scrollWidth.
      const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)
      const cellContentW = +(cellR.width - padX).toFixed(2)
      return {
        gridScrollW: gridEl.scrollWidth,
        gridClientW: gridEl.clientWidth,
        overflows: gridEl.scrollWidth > gridEl.clientWidth,
        stripH: +r.height.toFixed(2),
        chipW: +cr.width.toFixed(2),
        chipH: +cr.height.toFixed(2),
        cellW: +cellR.width.toFixed(2),
        cellContentW,
        // Does the chip spill past the space its cell actually has for it?
        chipSpillsCell: +cr.width.toFixed(2) > cellContentW + 0.5,
      }
    }
    const linkOf = (id) => {
      const a = document.getElementById(id + '-link')
      const dot = document.getElementById(id + '-dot')
      const ar = a.getBoundingClientRect()
      const dr = dot.getBoundingClientRect()
      return {
        h: +ar.height.toFixed(2),
        disp: getComputedStyle(a).display,
        clamped: a.scrollHeight > a.clientHeight + 1 || getComputedStyle(a).webkitLineClamp === '1',
        // Vertical offset between the dot's centre and the label's first line.
        dotCentreY: +(dr.y + dr.height / 2).toFixed(1),
        labelTopY: +ar.y.toFixed(1),
      }
    }
    return {
      docScrollW: document.documentElement.scrollWidth,
      docClientW: document.documentElement.clientWidth,
      stripPristine: stripOf('strip-pristine'),
      stripShipped: stripOf('strip-shipped'),
      stripRejected: stripOf('strip-rejected'),
      rowPristine: linkOf('row-pristine'),
      rowShipped: linkOf('row-shipped'),
      cbPristine: box('cb-pristine-box'),
      cbShipped: box('cb-shipped-box'),
      cellPristine: box('cb-pristine') && document.querySelector('#cb-pristine td').getBoundingClientRect().width,
      cellShipped: box('cb-shipped') && document.querySelector('#cb-shipped td').getBoundingClientRect().width,
    }
  })
  await page.close()
}
await browser.close()

const ok = (b) => (b ? '✔' : '✖')
for (const w of [390, 1024]) {
  const r = R[w]
  console.log(`\n  ===== ${w}px =====`)
  console.log(`  expiry strip   pristine chip ${r.stripPristine.chipW}x${r.stripPristine.chipH}  strip ${r.stripPristine.stripH}px  grid ${r.stripPristine.gridScrollW}/${r.stripPristine.gridClientW}`)
  console.log(`                 SHIPPED  chip ${r.stripShipped.chipW}x${r.stripShipped.chipH}  strip ${r.stripShipped.stripH}px  grid ${r.stripShipped.gridScrollW}/${r.stripShipped.gridClientW}`)
  console.log(`                 rejected chip ${r.stripRejected.chipW}x${r.stripRejected.chipH}  strip ${r.stripRejected.stripH}px  grid ${r.stripRejected.gridScrollW}/${r.stripRejected.gridClientW}`)
  console.log(`  activity link  pristine ${r.rowPristine.h}px (${r.rowPristine.disp})   SHIPPED ${r.rowShipped.h}px (${r.rowShipped.disp})`)
  console.log(`  checkbox col   pristine cell ${r.cellPristine?.toFixed(1)}px box ${r.cbPristine?.w}x${r.cbPristine?.h}   SHIPPED cell ${r.cellShipped?.toFixed(1)}px box ${r.cbShipped?.w}x${r.cbShipped?.h}`)
}

console.log('\n  --- the calls this slice made ---')
const p = R[390]
console.log(`  ${ok(p.stripShipped.chipH >= 44)} chip reaches 44px tall on the phone (${p.stripShipped.chipH}px, from ${p.stripPristine.chipH}px)`)
console.log(
  `  ${ok(!p.stripShipped.overflows)} TAP_MD leaves the 7-col grid inside the viewport ` +
    `(scrollW ${p.stripShipped.gridScrollW} vs clientW ${p.stripShipped.gridClientW})`,
)
console.log(
  `  ${ok(!p.stripShipped.chipSpillsCell)} …and the chip still fits inside its own cell ` +
    `(chip ${p.stripShipped.chipW}px in ${p.stripShipped.cellContentW}px of cell content box)`,
)
console.log(
  `  ${ok(p.stripRejected.chipSpillsCell)} TAP_ICON_MD would have SPILLED the chip out of its cell ` +
    `(chip ${p.stripRejected.chipW}px in ${p.stripRejected.cellContentW}px) — the grid keeps fitting ` +
    `(1fr tracks), so the damage is inside the cell, not a page scrollbar`,
)
console.log(
  `  ${ok(R[1024].stripRejected.chipW < R[1024].stripPristine.chipW)} …and its \`md:min-w-0\` would ALSO clobber the chip's own ` +
    `\`min-w-[1.5rem]\` on DESKTOP (${R[1024].stripPristine.chipW}px -> ${R[1024].stripRejected.chipW}px), which the shipped ` +
    `TAP_MD does not (${R[1024].stripShipped.chipW}px)`,
)
console.log(`  ${ok(p.docScrollW === p.docClientW)} the page itself gained no horizontal scroll (${p.docScrollW} vs ${p.docClientW})`)
console.log(`  ${ok(p.rowShipped.h >= 44)} activity title link reaches 44px (${p.rowPristine.h} -> ${p.rowShipped.h})`)
console.log(`  ${ok(p.rowShipped.disp === 'block')} …and stays a block box, so line-clamp-1 still applies (${p.rowShipped.disp})`)
console.log(`  ${ok(p.cbShipped.h >= 44 && p.cbShipped.w >= 44)} checkbox label is a real 44x44 box (${p.cbShipped.w}x${p.cbShipped.h})`)
console.log(`  · checkbox column cost on a phone: ${p.cellPristine?.toFixed(1)} -> ${p.cellShipped?.toFixed(1)}px`)

console.log('\n  --- desktop parity at 1024 (every one must be unchanged) ---')
const d = R[1024]
const same = (a, b, label) => console.log(`  ${ok(a === b)} ${label}: ${a} vs ${b}`)
same(d.stripPristine.chipH, d.stripShipped.chipH, 'expiry chip height')
same(d.stripPristine.stripH, d.stripShipped.stripH, 'expiry strip height')
same(d.rowPristine.h, d.rowShipped.h, 'activity title link height')
same(d.cbPristine?.h, d.cbShipped?.h, 'checkbox box height')
same(+d.cellPristine.toFixed(1), +d.cellShipped.toFixed(1), 'checkbox column width')
console.log(`  ${ok(d.docScrollW === d.docClientW)} no horizontal scroll at 1024 (${d.docScrollW} vs ${d.docClientW})`)
console.log()
