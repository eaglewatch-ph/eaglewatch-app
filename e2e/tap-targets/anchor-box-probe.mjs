/**
 * Slice 6 asked one question the brief answered too strictly, and an agent was
 * right to push back on it:
 *
 *   "Where the anchor is already a flex/grid CHILD, `md:inline` is wrong (it
 *    would re-inline a flex item's box on desktop)."
 *
 * CSS Display L3 §2.7 blockifies a flex item's own `display`, so `inline` on a
 * flex child should never take effect and `md:inline` should be a harmless
 * no-op there. That matters because `CoverageEditors.tsx`'s `linkCls` is ONE
 * shared const across THREE call sites — two in flow content (which NEED
 * `md:inline` to stay byte-identical on desktop) and one flex child. If the
 * brief's stricter claim were true, the const would have to be split.
 *
 * This measures it instead of arguing. Both parents, both widths, pristine
 * class string vs the shipped one — desktop must be byte-identical in both
 * parents, and only the phone height may move.
 *
 * Run: node e2e/tap-targets/anchor-box-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'
const BASE = 'text-xs text-blue-600 underline hover:no-underline'
const PRISTINE = BASE
const SHIPPED = `inline-flex items-center md:inline ${BASE} ${TAP_MD}`
// The variant the brief's stricter rule would have forced for the flex child.
const NO_REVERT = `inline-flex items-center ${BASE} ${TAP_MD}`

const PARENTS = {
  flex: 'display:flex;align-items:center;gap:12px;',
  flow: '', // a plain block container: the anchor sits in flow content
}
const VARIANTS = { pristine: PRISTINE, shipped: SHIPPED, noRevert: NO_REVERT }

const dir = 'e2e/tap-targets/cb-probe'
mkdirSync(dir, { recursive: true })
const cells = []
for (const [p, style] of Object.entries(PARENTS))
  for (const [v, cls] of Object.entries(VARIANTS))
    cells.push(`<div style="${style}padding:6px"><a id="${p}-${v}" class="${cls}" href="#">Open company page →</a></div>`)

writeFileSync(join(dir, 'anchor.html'), `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./anchor.css"></head><body style="margin:0">
${cells.join('\n')}</body></html>`)
writeFileSync(join(dir, 'anchor-in.css'), '@import "tailwindcss";\n@source "./anchor.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'anchor-in.css')} -o ${join(dir, 'anchor.css')}`, { stdio: 'pipe' })
const css = readFileSync(join(dir, 'anchor.css'), 'utf8')
if (!/min-height:\s*44px/.test(css)) { console.error('✖ sheet has no min-height:44px — probe would measure nothing'); process.exit(1) }

const browser = await webkit.launch()
const R = {}
for (const width of [390, 1024]) {
  const page = await browser.newPage({ viewport: { width, height: 900 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/anchor.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  if (cw !== width) { console.error(`✖ clientWidth ${cw} != ${width} — no viewport meta`); process.exit(1) }
  R[width] = await page.evaluate((ids) => Object.fromEntries(ids.map((id) => {
    const el = document.getElementById(id), r = el.getBoundingClientRect()
    return [id, { w: +r.width.toFixed(2), h: +r.height.toFixed(2), disp: getComputedStyle(el).display }]
  })), Object.keys(PARENTS).flatMap((p) => Object.keys(VARIANTS).map((v) => `${p}-${v}`)))
  await page.close()
}
await browser.close()

console.log('\n  parent  variant     390px  (w x h, computed display)      1024px')
console.log('  ' + '-'.repeat(78))
for (const p of Object.keys(PARENTS)) {
  for (const v of Object.keys(VARIANTS)) {
    const a = R[390][`${p}-${v}`], b = R[1024][`${p}-${v}`]
    console.log(`  ${p.padEnd(8)}${v.padEnd(11)}${`${a.w}x${a.h} ${a.disp}`.padEnd(32)}${b.w}x${b.h} ${b.disp}`)
  }
}
console.log()
for (const p of Object.keys(PARENTS)) {
  const base = R[1024][`${p}-pristine`], ship = R[1024][`${p}-shipped`], nr = R[1024][`${p}-noRevert`]
  const same = (x, y) => x.w === y.w && x.h === y.h
  console.log(`  ${p}: desktop shipped == pristine ? ${same(base, ship) ? '✔ YES (byte-identical)' : '✖ NO — ' + base.w + 'x' + base.h + ' -> ' + ship.w + 'x' + ship.h}`)
  console.log(`  ${p}: desktop noRevert == pristine ? ${same(base, nr) ? '✔ YES' : '✖ NO — ' + base.w + 'x' + base.h + ' -> ' + nr.w + 'x' + nr.h}`)
}
console.log()
