/**
 * Slice 8 (`app/(showcase)`) decides its breakpoint family as TAP_ALWAYS — the
 * section has ZERO `md:` and ZERO `lg:` classes and its only layout switch is
 * `xl`, for which no TAP_* family exists. That removes the desktop-revert
 * question every earlier slice spent its measurement budget on, and replaces it
 * with a different one: with no `md:min-h-0` to undo anything, every constant
 * applies at EVERY width, so each shape has to be right on the wallboard too.
 *
 * Five claims the brief makes, measured instead of asserted:
 *
 *   1. A `<button>` needs NOTHING but the constant — the UA centres its content
 *      vertically, so no `inline-flex items-center` is required. This carries 32
 *      of the section's 45 controls, so it is the one worth proving.
 *   2. …including a `display:block` button with two STACKED children, which
 *      must stay stacked (adding `flex items-center` there would put them side
 *      by side — a real regression the brief has to forbid).
 *   3. `TAP_ICON_ALWAYS` beats a competing `h-7 w-7` / `h-9 w-9` at every width
 *      (min-height/min-width vs height/width — different properties, so
 *      tailwind-merge keeps both and the minimum wins). No re-pin needed, and
 *      therefore no order dependency: this is the opposite of #1036's
 *      `min-h-[36px]` + `TAP_MD` collapse, because there is no `md:` half.
 *   4. A `<input type="range">` grows its BOX, not its thumb — the #1035
 *      checkbox trap (`min-h` on a replaced element balloons the glyph) must
 *      NOT recur here. Prior art: TroubleControls.tsx:197, DensityControl.tsx:25.
 *   5. `TAP_SELECT_ALWAYS` (`h-11`) really is 44px in WebKit where a min-height
 *      family is not — the guard's oldest rule, re-confirmed on this page's own
 *      borderless `px-2 py-1` select.
 *
 * Run: node e2e/tap-targets/showcase-shape-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_ALWAYS = 'min-h-[44px] touch-manipulation'
const TAP_ICON_ALWAYS = 'min-h-[44px] min-w-[44px] touch-manipulation'
const TAP_SELECT_ALWAYS = 'h-11 touch-manipulation'

// Each case: the pristine class string lifted verbatim from the section, and
// the shipped one. `html` builds the element around a given class string.
const CASES = {
  // 1. the CHROME_CHIP_CLASS chip (StatusFilter.tsx:32) — 9 elements, 4 files
  chip: {
    pristine: 'rounded-full px-3 py-1 text-[11px] font-medium',
    shipped: `rounded-full px-3 py-1 text-[11px] font-medium ${TAP_ALWAYS} inline-flex items-center`,
    // the variant the brief says is UNNECESSARY — constant only, no display class
    bare: `rounded-full px-3 py-1 text-[11px] font-medium ${TAP_ALWAYS}`,
    html: (id, c) => `<button id="${id}" class="${c}"><span id="${id}-kid">Health colors</span></button>`,
  },
  // 2. a display:block button with two STACKED children (ShowcaseSearchBox.tsx:43)
  stacked: {
    pristine: 'block w-full px-3 py-1.5 text-left text-xs',
    shipped: `block w-full px-3 py-1.5 text-left text-xs ${TAP_ALWAYS}`,
    bare: `block w-full px-3 py-1.5 text-left text-xs ${TAP_ALWAYS}`,
    html: (id, c) =>
      `<button id="${id}" class="${c}"><span id="${id}-kid" class="font-medium">SM City North EDSA</span><span class="block text-[10px]">McDonald's</span></button>`,
  },
  // 3. a square icon-only button with a competing height (ShareControls.tsx:191)
  icon: {
    pristine: 'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-sm',
    shipped: `flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-sm ${TAP_ICON_ALWAYS}`,
    // order control: the constant FIRST must give the same answer, because
    // min-height and height are different properties (no twMerge contest).
    bare: `${TAP_ICON_ALWAYS} flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-sm`,
    html: (id, c) => `<button id="${id}" class="${c}"><span id="${id}-kid">&times;</span></button>`,
  },
  // 4. the range slider (TroubleScrubber.tsx:68)
  range: {
    pristine: 'mt-3 w-full accent-current [&::-webkit-slider-thumb]:h-5 [&::-webkit-slider-thumb]:w-5',
    shipped: `${TAP_ALWAYS} mt-3 w-full accent-current [&::-webkit-slider-thumb]:h-5 [&::-webkit-slider-thumb]:w-5`,
    bare: `${TAP_ALWAYS} mt-3 w-full accent-current [&::-webkit-slider-thumb]:h-5 [&::-webkit-slider-thumb]:w-5`,
    html: (id, c) => `<input id="${id}" type="range" min="0" max="10" value="5" class="${c}">`,
  },
  // 5. the borderless select (TroubleScrubber.tsx:58) — min-height would LOSE
  select: {
    pristine: 'rounded-md border bg-transparent px-2 py-1 text-xs',
    shipped: `${TAP_SELECT_ALWAYS} rounded-md border bg-transparent px-2 py-1 text-xs`,
    // the WRONG constant, kept as a control: it must NOT reach 44px
    bare: `${TAP_ALWAYS} rounded-md border bg-transparent px-2 py-1 text-xs`,
    html: (id, c) => `<select id="${id}" class="${c}"><option>Monthly</option></select>`,
  },
  // 6. a bare glyph anchor (TyphoonPanel.tsx:69) — an inline box ignores min-height
  anchorGlyph: {
    pristine: 'shrink-0 text-[11px]',
    shipped: `shrink-0 text-[11px] ${TAP_ICON_ALWAYS} inline-flex items-center justify-center`,
    // the variant the guard's <a> pass exists to reject: constant, no box
    bare: `shrink-0 text-[11px] ${TAP_ICON_ALWAYS}`,
    html: (id, c) => `<a id="${id}" href="#" class="${c}"><span id="${id}-kid">&#8599;</span></a>`,
  },
  // 7. a display:block anchor row (TroublePanel.tsx:56)
  anchorBlock: {
    pristine: 'mt-1 block border-t pt-1 text-[11px]',
    shipped: `mt-1 border-t pt-1 text-[11px] ${TAP_ALWAYS} flex items-center`,
    // keeping `block` — does min-height apply, and where does the text sit?
    bare: `mt-1 block border-t pt-1 text-[11px] ${TAP_ALWAYS}`,
    html: (id, c) => `<a id="${id}" href="#" class="${c}"><span id="${id}-kid">Open site roster &rarr;</span></a>`,
  },
}

const VARIANTS = ['pristine', 'shipped', 'bare']
const dir = 'e2e/tap-targets/showcase-probe'
mkdirSync(dir, { recursive: true })
const cells = []
for (const [name, c] of Object.entries(CASES))
  for (const v of VARIANTS)
    cells.push(`<div style="padding:6px;width:280px">${c.html(`${name}-${v}`, c[v])}</div>`)

writeFileSync(
  join(dir, 'showcase.html'),
  `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./showcase.css"></head><body style="margin:0">
${cells.join('\n')}</body></html>`,
)
writeFileSync(join(dir, 'showcase-in.css'), '@import "tailwindcss";\n@source "./showcase.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'showcase-in.css')} -o ${join(dir, 'showcase.css')}`, {
  stdio: 'pipe',
})
const css = readFileSync(join(dir, 'showcase.css'), 'utf8')
// #1012 trap 1 + #1017 trap 4: assert the sheet really carries the classes this
// probe is about, with a sentinel that only this probe's own strings can emit.
for (const sel of [/min-height:\s*44px/, /min-width:\s*44px/, /height:\s*calc\(var\(--spacing\)\s*\*\s*11\)|height:\s*2\.75rem/])
  if (!sel.test(css)) { console.error('✖ compiled sheet is missing ' + sel + ' — the probe would measure nothing'); process.exit(1) }

const browser = await webkit.launch()
const R = {}
for (const width of [390, 1024, 1440]) {
  const page = await browser.newPage({ viewport: { width, height: 1400 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/showcase.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  // #1009 trap: a file:// page with no viewport meta lays out at 980px and every
  // null result reads as "no change".
  if (cw !== width) { console.error(`✖ clientWidth ${cw} != ${width} — no viewport meta`); process.exit(1) }
  R[width] = await page.evaluate(
    (ids) =>
      Object.fromEntries(
        ids.map((id) => {
          const el = document.getElementById(id)
          const r = el.getBoundingClientRect()
          const kid = document.getElementById(id + '-kid')
          const kr = kid?.getBoundingClientRect()
          return [
            id,
            {
              w: +r.width.toFixed(2),
              h: +r.height.toFixed(2),
              disp: getComputedStyle(el).display,
              // where the first child sits INSIDE the box: top gap vs bottom gap.
              // equal (±1px) = vertically centred; a big bottom gap = top-aligned.
              top: kr ? +(kr.top - r.top).toFixed(1) : null,
              bot: kr ? +(r.bottom - kr.bottom).toFixed(1) : null,
              kidH: kr ? +kr.height.toFixed(1) : null,
              // stacked children must stay stacked: the 2nd child's top must be
              // BELOW the first child's bottom.
              stacked:
                el.children.length > 1
                  ? el.children[1].getBoundingClientRect().top >= kr.bottom - 0.5
                  : null,
            },
          ]
        }),
      ),
    Object.entries(CASES).flatMap(([n]) => VARIANTS.map((v) => `${n}-${v}`)),
  )
  await page.close()
}
await browser.close()

const pad = (s, n) => String(s).padEnd(n)
for (const width of [390, 1024, 1440]) {
  console.log(`\n=== WebKit @ ${width}px ===`)
  console.log('  ' + pad('case', 14) + pad('variant', 10) + pad('w x h', 18) + pad('display', 14) + pad('top/bot', 14) + 'stacked')
  console.log('  ' + '-'.repeat(80))
  for (const n of Object.keys(CASES)) {
    for (const v of VARIANTS) {
      const m = R[width][`${n}-${v}`]
      console.log(
        '  ' + pad(n, 14) + pad(v, 10) + pad(`${m.w} x ${m.h}`, 18) + pad(m.disp, 14) +
          pad(m.top === null ? '—' : `${m.top}/${m.bot}`, 14) + (m.stacked === null ? '—' : m.stacked),
      )
    }
  }
}

console.log('\n=== the five claims ===')
const at = (w, k) => R[w][k]
const ok = (b) => (b ? '✔' : '✖')
const c1 = [390, 1024, 1440].every((w) => at(w, 'chip-bare').h >= 44 && Math.abs(at(w, 'chip-bare').top - at(w, 'chip-bare').bot) <= 1)
console.log(`  1. <button> + constant only is 44px AND vertically centred (no inline-flex needed): ${ok(c1)}`)
const c2 = [390, 1024, 1440].every((w) => at(w, 'stacked-bare').h >= 44 && at(w, 'stacked-bare').stacked === true)
console.log(`  2. a display:block button keeps its children STACKED at 44px: ${ok(c2)}`)
const c3 = [390, 1024, 1440].every((w) => {
  const a = at(w, 'icon-shipped'), b = at(w, 'icon-bare')
  return a.w >= 44 && a.h >= 44 && a.w === b.w && a.h === b.h
})
console.log(`  3. TAP_ICON_ALWAYS beats h-7 w-7 at every width, and ORDER does not matter: ${ok(c3)}`)
const c4 = [390, 1024, 1440].every((w) => at(w, 'range-shipped').h >= 44 && at(w, 'range-shipped').h <= 46)
console.log(`  4. <input type=range> grows its BOX to 44px (pristine ${at(390, 'range-pristine').h}px): ${ok(c4)}`)
const c5 = [390, 1024, 1440].every((w) => at(w, 'select-shipped').h >= 43 && at(w, 'select-bare').h < 43)
console.log(`  5. TAP_SELECT_ALWAYS reaches 44px where the min-height family does NOT (bare = ${at(390, 'select-bare').h}px): ${ok(c5)}`)
const c6 = [390, 1024, 1440].every((w) => at(w, 'anchorGlyph-shipped').h >= 44 && at(w, 'anchorGlyph-bare').h < 44)
console.log(`  6. a bare <a> needs the box: shipped ${at(390, 'anchorGlyph-shipped').h}px vs no-box ${at(390, 'anchorGlyph-bare').h}px: ${ok(c6)}`)
const ab = at(390, 'anchorBlock-bare'), asx = at(390, 'anchorBlock-shipped')
console.log(`  7. a display:block <a> honours min-height (${ab.h}px) but is TOP-aligned (top/bot ${ab.top}/${ab.bot}); flex items-center centres it (${asx.top}/${asx.bot})`)
console.log()
