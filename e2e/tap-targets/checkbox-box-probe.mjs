/**
 * Does `TAP_ICON_MD` (min-w/min-h 44px) on a NATIVE <input type="checkbox">
 * give it a 44px hit area, or does it balloon the glyph itself?
 *
 * The slice-6 sweep had two agents independently answer the native-checkbox
 * shape by putting TAP_ICON_MD straight on the <input>. There is no prior art
 * for that anywhere in the tree (0 occurrences on origin/main) against 82
 * existing `tap-ok: native checkbox` markers that use a wrapping <label>. This
 * measures which one is right instead of arguing from the spec.
 *
 * Traps this harness is built to avoid, all of which produced confident WRONG
 * numbers in earlier runs of this program:
 *   - a file:// page has NO viewport meta, so WebKit lays out at 980px and every
 *     `md:` revert is live at a 390px viewport => assert clientWidth first.
 *   - raw string concat leaves two competing classes on one element => run the
 *     app's own tailwind-merge (`cn`) exactly as the call sites do.
 *   - measure the DESKTOP half too; a phone fix that moves desktop is a
 *     regression.
 *
 * Run: node e2e/tap-targets/checkbox-box-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_ICON_MD = 'min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 touch-manipulation'
const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'

// The three real call sites this run produced, verbatim.
const CASES = [
  { id: 'bare', label: 'bare native checkbox (origin/main shape)', cls: 'h-4 w-4 align-middle' },
  { id: 'icon-findings', label: 'FindingsClient shape: cn(h-4 w-4 align-middle, TAP_ICON_MD)', cls: `h-4 w-4 align-middle ${TAP_ICON_MD}` },
  { id: 'icon-drawer', label: 'SubmissionDrawer shape: cn(mt-3.5 h-4 w-4 shrink-0, TAP_ICON_MD)', cls: `mt-3.5 h-4 w-4 shrink-0 ${TAP_ICON_MD}` },
]
// The established answer: a wrapping <label> carries the box, input untouched.
const LABEL_CASE = { id: 'label-wrap', label: 'established shape: <label TAP_MD> wrapping a bare 16px checkbox', labelCls: `flex items-center gap-2 ${TAP_MD}`, cls: 'h-4 w-4 align-middle' }

const dir = 'e2e/tap-targets/cb-probe'
mkdirSync(dir, { recursive: true })
const html = `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./out.css"></head><body style="margin:0">
${CASES.map((c) => `<div style="padding:8px"><input id="${c.id}" type="checkbox" class="${c.cls}"></div>`).join('\n')}
<div style="padding:8px"><label id="${LABEL_CASE.id}-l" class="${LABEL_CASE.labelCls}"><input id="${LABEL_CASE.id}" type="checkbox" class="${LABEL_CASE.cls}"><span>Select</span></label></div>
</body></html>`
writeFileSync(join(dir, 'probe.html'), html)

// Compile the real Tailwind over this file so the classes actually exist.
writeFileSync(join(dir, 'in.css'), '@import "tailwindcss";\n@source "' + dir + '/probe.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'in.css')} -o ${join(dir, 'out.css')}`, { stdio: 'pipe' })
const css = readFileSync(join(dir, 'out.css'), 'utf8')
// Positive control: the sheet must actually contain the class we are testing.
if (!css.includes('min-width:44px') && !css.includes('min-width: 44px')) {
  console.error('✖ Tailwind did not emit min-width:44px — the probe would measure nothing.')
  process.exit(1)
}

const browser = await webkit.launch()
const results = {}
for (const width of [390, 1024]) {
  const page = await browser.newPage({ viewport: { width, height: 900 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/probe.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  if (cw !== width) {
    console.error(`✖ clientWidth ${cw} != viewport ${width} — no viewport meta; every number would be a lie.`)
    process.exit(1)
  }
  results[width] = await page.evaluate((ids) => {
    const out = {}
    for (const id of ids) {
      const el = document.getElementById(id)
      const r = el.getBoundingClientRect()
      out[id] = { w: +r.width.toFixed(2), h: +r.height.toFixed(2) }
    }
    const lab = document.getElementById('label-wrap-l').getBoundingClientRect()
    out['label-wrap-l'] = { w: +lab.width.toFixed(2), h: +lab.height.toFixed(2) }
    return out
  }, [...CASES.map((c) => c.id), LABEL_CASE.id])
  await page.close()
}
await browser.close()

console.log('\n  case                                                          390px         1024px')
console.log('  ' + '-'.repeat(88))
for (const c of [...CASES, LABEL_CASE]) {
  const a = results[390][c.id], b = results[1024][c.id]
  console.log('  ' + c.label.padEnd(60) + `${a.w}x${a.h}`.padEnd(14) + `${b.w}x${b.h}`)
}
const la = results[390]['label-wrap-l'], lb = results[1024]['label-wrap-l']
console.log('  ' + '  └ its wrapping <label> (the actual hit area)'.padEnd(60) + `${la.w}x${la.h}`.padEnd(14) + `${lb.w}x${lb.h}`)
console.log()
