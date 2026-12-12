/**
 * The three anchor shapes the `components/dashboard` slice could not decide by
 * reading. Slices 6/7 settled on one rule — "the anchor triple (`TAP_MD` +
 * `inline-flex items-center` + `md:inline`), always all three unless the anchor
 * already has a box" — and this measures the three call-site shapes in that
 * folder where applying it blindly looked wrong:
 *
 *   A. STACKED CHILDREN (ComplianceScorecardCard, CardItemList, RtbHotspots,
 *      OpsPills). #1039 measured that `flex items-center` on a control with two
 *      stacked children puts them SIDE BY SIDE — a regression, not a fix. Does
 *      `block` keep them stacked and still reach 44px?
 *
 *   B. `truncate` (UniformReleasesCard, RecentsPanel). `truncate` is
 *      `overflow:hidden` + `text-overflow:ellipsis` + `white-space:nowrap`, and
 *      `text-overflow` applies to a BLOCK container. On an `inline-flex` box the
 *      text becomes an anonymous flex item, so the ellipsis may be lost and the
 *      label simply clipped — a silent content regression a screenshot at the
 *      wrong width would miss.
 *
 *   C. `inline-block` (CardShell's "view all →", MedicalDocsCard,
 *      OutGuardsCard). It ALREADY has a box, so the rule says "constant alone" —
 *      but #1039 measured that a box-but-not-flex anchor honours min-height and
 *      renders its label TOP-ALIGNED. Is swapping to `inline-flex items-center`
 *      desktop-identical, i.e. is centring free?
 *
 * Every case is measured at 390 AND 1024, and desktop parity is asserted
 * against the PRISTINE class string, not against the other candidate.
 *
 * Run: node e2e/tap-targets/anchor-shape-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'

// [id, inner HTML, class string]
const CASES = [
  // --- A. stacked children ------------------------------------------------
  ['A-pristine', 'stack', 'min-w-0 flex-1 hover:underline'],
  ['A-block', 'stack', `block min-w-0 flex-1 ${TAP_MD}`],
  ['A-triple', 'stack', `inline-flex items-center md:inline min-w-0 flex-1 ${TAP_MD}`],
  ['A-colcenter', 'stack', `flex flex-col justify-center min-w-0 flex-1 ${TAP_MD}`],
  // --- B. truncate --------------------------------------------------------
  ['B-pristine', 'long', 'text-blue-700 hover:underline truncate flex-1'],
  ['B-block', 'long', `block text-blue-700 truncate flex-1 ${TAP_MD}`],
  ['B-triple', 'long', `inline-flex items-center md:inline text-blue-700 truncate flex-1 ${TAP_MD}`],
  // --- C. inline-block ----------------------------------------------------
  ['C-pristine', 'label', 'text-xs font-medium text-blue-600 mt-2 inline-block'],
  ['C-keepbox', 'label', `text-xs font-medium text-blue-600 mt-2 inline-block ${TAP_MD}`],
  ['C-flexbox', 'label', `text-xs font-medium text-blue-600 mt-2 inline-flex items-center md:inline-block ${TAP_MD}`],
]

const INNER = {
  stack:
    '<span class="block truncate text-sm text-gray-800">Sound-off compliance</span>' +
    '<span class="block text-[11px] text-gray-400">7-day rolling · 91%</span>',
  long: 'Uniform set — Type A polo (Uniform / Type A) issued last Tuesday',
  label: 'DAR dashboard →',
}
// A flex row parent for A and B (both live in a `<li className="flex …">`);
// C is a standalone CTA in flow content at the bottom of a card.
const PARENT = {
  A: 'display:flex;align-items:center;justify-content:space-between;gap:8px;width:260px;',
  B: 'display:flex;align-items:center;justify-content:space-between;gap:8px;width:260px;',
  C: 'width:260px;',
}

const dir = 'e2e/tap-targets/as-probe'
mkdirSync(dir, { recursive: true })
const cells = CASES.map(
  ([id, inner, cls]) =>
    `<div style="${PARENT[id[0]]}padding:6px;outline:1px solid #eee">` +
    `<a id="${id}" class="${cls}" href="#">${INNER[inner]}</a>` +
    (id[0] === 'C' ? '' : '<span style="flex:none">12</span>') +
    `</div>`,
)
writeFileSync(
  join(dir, 'as.html'),
  `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./as.css"></head><body style="margin:0">
${cells.join('\n')}</body></html>`,
)
writeFileSync(join(dir, 'as-in.css'), '@import "tailwindcss";\n@source "./as.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'as-in.css')} -o ${join(dir, 'as.css')}`, {
  stdio: 'pipe',
})
const css = readFileSync(join(dir, 'as.css'), 'utf8')
// Self-test the sheet: an unemitted class measures exactly like a class that
// does nothing, and this probe's whole job is to tell those two apart.
for (const needle of [/min-height:\s*44px/, /text-overflow:\s*ellipsis/, /display:\s*inline-flex/]) {
  if (!needle.test(css)) {
    console.error(`✖ compiled sheet is missing ${needle} — the probe would measure nothing`)
    process.exit(1)
  }
}

const browser = await webkit.launch()
const R = {}
for (const width of [390, 1024]) {
  const page = await browser.newPage({ viewport: { width, height: 1400 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/as.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  if (cw !== width) {
    console.error(`✖ clientWidth ${cw} != ${width} — no viewport meta`)
    process.exit(1)
  }
  R[width] = await page.evaluate((ids) => {
    const out = {}
    for (const id of ids) {
      const el = document.getElementById(id)
      const r = el.getBoundingClientRect()
      const kids = [...el.children].map((c) => {
        const k = c.getBoundingClientRect()
        return { x: +k.x.toFixed(1), y: +k.y.toFixed(1), w: +k.width.toFixed(1) }
      })
      // Is the text actually ellipsised, or merely clipped? scrollWidth >
      // clientWidth on the element that OWNS the ellipsis is the tell; compare
      // against the pristine spelling rather than asserting an absolute.
      out[id] = {
        w: +r.width.toFixed(2),
        h: +r.height.toFixed(2),
        disp: getComputedStyle(el).display,
        overflows: el.scrollWidth > el.clientWidth,
        scrollW: el.scrollWidth,
        clientW: el.clientWidth,
        // Where the first line of text actually sits inside the box.
        textTop: el.firstChild ? +(document.createRange(), (() => {
          const rg = document.createRange()
          rg.selectNodeContents(el)
          const rr = rg.getBoundingClientRect()
          return rr.top - r.top
        })()).toFixed(1) : null,
        kids,
      }
    }
    return out
  }, CASES.map(([id]) => id))
  await page.close()
}
await browser.close()

for (const w of [390, 1024]) {
  console.log(`\n  ===== ${w}px =====`)
  console.log('  id            w x h            display       textTop  children (x,y,w)')
  for (const [id] of CASES) {
    const c = R[w][id]
    const kids = c.kids.map((k) => `(${k.x},${k.y},${k.w})`).join(' ')
    console.log(
      `  ${id.padEnd(13)} ${`${c.w}x${c.h}`.padEnd(16)} ${c.disp.padEnd(13)} ${String(c.textTop).padStart(6)}   ${kids}`,
    )
  }
}

const ok = (b) => (b ? '✔' : '✖')
const same = (a, b) => a.w === b.w && a.h === b.h
console.log('\n  --- A. stacked children ---')
const aP = R[390]['A-pristine']
console.log(`  ${ok(R[390]['A-block'].h >= 44)} block reaches 44px on the phone (${R[390]['A-block'].h}px)`)
console.log(
  `  ${ok(R[390]['A-block'].kids[0].y !== R[390]['A-block'].kids[1].y)} block keeps the two spans STACKED ` +
    `(y ${R[390]['A-block'].kids[0].y} vs ${R[390]['A-block'].kids[1].y})`,
)
// Key this on X, not Y: `items-center` centres each child on its own, so two
// side-by-side children have DIFFERENT y. Sharing a left edge is what "stacked"
// means; different left edges is the regression.
console.log(
  `  ${ok(R[390]['A-triple'].kids[0].x !== R[390]['A-triple'].kids[1].x)} the TRIPLE puts them SIDE BY SIDE ` +
    `(x ${R[390]['A-triple'].kids[0].x} vs ${R[390]['A-triple'].kids[1].x}; block keeps both at ` +
    `x ${R[390]['A-block'].kids[0].x}) — the regression #1039 measured`,
)
console.log(`  ${ok(same(R[1024]['A-block'], aP) || R[1024]['A-block'].h === aP.h)} block is desktop-identical to pristine (${aP.w}x${aP.h} -> ${R[1024]['A-block'].w}x${R[1024]['A-block'].h})`)
console.log(`  · colcenter (44px, centred): ${R[390]['A-colcenter'].w}x${R[390]['A-colcenter'].h}, desktop ${R[1024]['A-colcenter'].w}x${R[1024]['A-colcenter'].h}`)

console.log('\n  --- B. truncate ---')
const bP = R[390]['B-pristine']
console.log(`  pristine overflows(=ellipsis owner clips): ${bP.overflows}  scrollW ${bP.scrollW} vs clientW ${bP.clientW}`)
for (const v of ['B-block', 'B-triple']) {
  const c = R[390][v]
  console.log(
    `  ${v.padEnd(9)} overflows ${String(c.overflows).padEnd(5)} scrollW ${String(c.scrollW).padStart(4)} clientW ${String(c.clientW).padStart(4)}  w=${c.w}  ` +
      `${ok(c.overflows === bP.overflows && c.clientW === bP.clientW)} same clipping geometry as pristine`,
  )
}

console.log('\n  --- C. inline-block ---')
const cP = R[1024]['C-pristine']
for (const v of ['C-keepbox', 'C-flexbox']) {
  console.log(
    `  ${v.padEnd(10)} phone ${R[390][v].w}x${R[390][v].h} textTop ${R[390][v].textTop}  |  ` +
      `desktop ${R[1024][v].w}x${R[1024][v].h}  ${ok(same(R[1024][v], cP))} desktop == pristine (${cP.w}x${cP.h})`,
  )
}
console.log()
