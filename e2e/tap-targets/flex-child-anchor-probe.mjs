/**
 * Is `components/reports/IncidentDashboard.tsx:204` a real defect?
 *
 * The Tier C audit recorded ONE live defect in the uncovered
 * `components/{reports,admin,dashboard}` set: a `<Link>` carrying `TAP_ALWAYS`
 * and no box class of its own, which is exactly what `lint:tap`'s `HAS_BOX`
 * pass reports as "still an INLINE box — min-height does not apply to one".
 *
 * But that `<Link>` is an in-flow child of `<div className="flex items-center
 * gap-3">`, and CSS Display L3 §2.7 blockifies a flex item's own `display`.
 * If the spec is right the min-height DOES apply and the finding is the
 * guard's FALSE-RED half (`HAS_BOX` reads an element's own class string and
 * cannot see its parent), not a defect.
 *
 * #1097 concluded that from the spec and explicitly declined to file it
 * without measuring. This measures it.
 *
 * The three variants answer the whole question:
 *   - `flow-shipped`  — the same class string in a PLAIN BLOCK parent. This is
 *     the control: if it does NOT reach 44px, the probe can see the defect.
 *   - `flex-shipped`  — the real call site. If it reaches 44px, no defect.
 *   - `flex-boxed`    — the class string the guard is asking for (`block`
 *     added). If it is byte-identical to `flex-shipped`, the guard's demanded
 *     fix is a no-op, which is the second half of the claim.
 *
 * Run: node e2e/tap-targets/flex-child-anchor-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_ALWAYS = 'min-h-[44px] touch-manipulation'
// The literal class string IncidentDashboard.tsx:204 ships, minus the constant.
const BASE = 'text-xs font-medium text-blue-700 hover:underline'
const SHIPPED = `${BASE} ${TAP_ALWAYS}`
const BOXED = `block ${BASE} ${TAP_ALWAYS}`

const PARENTS = {
  // The real one: `<div className="flex items-center gap-3">`.
  flex: 'display:flex;align-items:center;gap:12px;',
  // The control: a plain block container, where an inline <a> really is inline.
  flow: '',
}
const VARIANTS = { pristine: BASE, shipped: SHIPPED, boxed: BOXED }

const dir = 'e2e/tap-targets/fc-probe'
mkdirSync(dir, { recursive: true })
const cells = []
for (const [p, style] of Object.entries(PARENTS))
  for (const [v, cls] of Object.entries(VARIANTS))
    cells.push(
      `<div style="${style}padding:6px"><p class="text-xs">Monthly Trend</p><a id="${p}-${v}" class="${cls}" href="#">Statistics →</a></div>`,
    )

writeFileSync(
  join(dir, 'fc.html'),
  `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./fc.css"></head><body style="margin:0">
${cells.join('\n')}</body></html>`,
)
writeFileSync(join(dir, 'fc-in.css'), '@import "tailwindcss";\n@source "./fc.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'fc-in.css')} -o ${join(dir, 'fc.css')}`, {
  stdio: 'pipe',
})
const css = readFileSync(join(dir, 'fc.css'), 'utf8')
// Self-test the sheet before believing any null result: an unemitted class
// measures exactly like a class that does nothing.
if (!/min-height:\s*44px/.test(css)) {
  console.error('✖ sheet has no min-height:44px — the probe would measure nothing')
  process.exit(1)
}

const browser = await webkit.launch()
const R = {}
for (const width of [390, 1024]) {
  const page = await browser.newPage({ viewport: { width, height: 900 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/fc.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  if (cw !== width) {
    console.error(`✖ clientWidth ${cw} != ${width} — no viewport meta, layout is not the viewport`)
    process.exit(1)
  }
  R[width] = await page.evaluate(
    (ids) =>
      Object.fromEntries(
        ids.map((id) => {
          const el = document.getElementById(id)
          const r = el.getBoundingClientRect()
          return [
            id,
            { w: +r.width.toFixed(2), h: +r.height.toFixed(2), disp: getComputedStyle(el).display },
          ]
        }),
      ),
    Object.keys(PARENTS).flatMap((p) => Object.keys(VARIANTS).map((v) => `${p}-${v}`)),
  )
  await page.close()
}
await browser.close()

console.log('\n  parent  variant     390px (w x h, computed display)        1024px')
console.log('  ' + '-'.repeat(78))
for (const p of Object.keys(PARENTS))
  for (const v of Object.keys(VARIANTS)) {
    const a = R[390][`${p}-${v}`]
    const b = R[1024][`${p}-${v}`]
    console.log(
      `  ${p.padEnd(8)}${v.padEnd(11)}${`${a.w}x${a.h} ${a.disp}`.padEnd(38)}${b.w}x${b.h} ${b.disp}`,
    )
  }

console.log()
const flowShipped = R[390]['flow-shipped']
const flexShipped = R[390]['flex-shipped']
const flexBoxed = R[390]['flex-boxed']
console.log(
  `  CONTROL — in FLOW content the constant alone does NOT reach 44px ? ` +
    `${flowShipped.h < 44 ? `✔ YES (${flowShipped.h}px) — the probe can see the defect` : `✖ NO (${flowShipped.h}px) — probe proves nothing`}`,
)
console.log(
  `  CLAIM   — as a FLEX CHILD the constant DOES reach 44px ? ` +
    `${flexShipped.h >= 44 ? `✔ YES (${flexShipped.h}px) — guard finding is a FALSE RED` : `✖ NO (${flexShipped.h}px) — it is a REAL defect`}`,
)
console.log(
  `  NO-OP   — adding \`block\` changes nothing as a flex child ? ` +
    `${flexBoxed.h === flexShipped.h && flexBoxed.w === flexShipped.w ? '✔ YES (byte-identical)' : `✖ NO — ${flexShipped.w}x${flexShipped.h} -> ${flexBoxed.w}x${flexBoxed.h}`}`,
)
console.log()
