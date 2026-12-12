// e2e/tap-targets/callsite-harness/run.mjs
//
// Measures every case in cases.mjs, BEFORE vs AFTER, in WebKit at 390 (iPhone
// 13) and 1024 (the first width above `md`, where every fix here must be a
// byte-for-byte no-op).
//
// The metric is NOT getBoundingClientRect. It is: starting at the control's
// centre, how far can a tap drift and still land on something that activates
// THIS control? That is what `elementFromPoint` + the label→control association
// answers, and it is the only measurement that can see the trap the primitive
// slop hit — a neighbour's 44px square painting over your own centre.
//
//   node e2e/tap-targets/callsite-harness/run.mjs

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { webkit } from 'playwright'
import { buildHtml, OUT_DIR } from './build.mjs'
import { CASES, SIZED_CASES } from './cases.mjs'

const ALL = [...CASES, ...SIZED_CASES]

/** A wrapping/split case counts its rows; a sized case counts its group items. */
const caseCount = (c) => c.n ?? c.labels.length

const CSS = join(OUT_DIR, 'app.css')

function compileCss() {
  mkdirSync(OUT_DIR, { recursive: true })
  execFileSync(
    'npx',
    ['@tailwindcss/cli', '-i', 'app/globals.css', '-o', CSS, '--minify'],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  )
  if (!existsSync(CSS)) throw new Error('tailwind produced no stylesheet')

  // 🚨 Positive-control the stylesheet, not the page. Tailwind only emits
  // classes it finds in SOURCE; if it ever stops scanning this directory the
  // harness renders unstyled and every element measures its unstyled size —
  // which reads exactly like "the fix changed nothing". #1012 lost a run to
  // this.
  //
  // `min-h-[43px]` is the load-bearing one: it is the sentinel in build.mjs and
  // appears NOWHERE else in the repo, so it is present if and only if this
  // directory was scanned. The other three are the fix itself — they would
  // survive on app source alone, so they only prove Tailwind produced a real
  // sheet, not that it saw the harness. Both checks are worth having; only the
  // first one has teeth.
  const css = readFileSync(CSS, 'utf8')
  for (const needle of ['min-h-\\[43px\\]', 'min-h-\\[44px\\]', 'min-w-\\[44px\\]', 'before\\:h-11']) {
    if (!css.includes(needle)) {
      throw new Error(
        `compiled stylesheet has no \`${needle}\` rule — Tailwind did not scan the harness, ` +
        `so nothing below would be measuring the real classes`,
      )
    }
  }
}

/**
 * Walk 1px at a time out from the control's centre and report the contiguous
 * run, in each direction, over which elementFromPoint resolves to this control
 * (directly, or via a <label> that is associated with it).
 */
const PROBE = (probe) => {
  const el = document.querySelector('[data-probe="' + probe + '"]')
  if (!el) return { missing: true }
  // 🚨 elementFromPoint takes VIEWPORT coordinates. Without this every probe
  // below the fold reads as "does not own its own centre" — indistinguishable
  // from the real defect it is looking for.
  el.scrollIntoView({ block: 'center' })
  const r = el.getBoundingClientRect()
  const cx = Math.round(r.left + r.width / 2)
  const cy = Math.round(r.top + r.height / 2)
  const ownsPoint = (x, y) => {
    const hit = document.elementFromPoint(x, y)
    if (!hit) return false
    if (hit === el || el.contains(hit)) return true
    const lbl = hit.closest('label')
    if (!lbl) return false
    if (lbl.contains(el)) return true
    const forId = lbl.getAttribute('for')
    return !!forId && forId === el.id
  }
  if (!ownsPoint(cx, cy)) {
    return { box: [r.width, r.height], ownsCentre: false, up: 0, down: 0, left: 0, right: 0 }
  }
  const run = (dx, dy) => {
    let n = 0
    while (n < 60 && ownsPoint(cx + dx * (n + 1), cy + dy * (n + 1))) n++
    return n
  }
  const lbl = el.closest('label') ?? document.querySelector('label[for="' + el.id + '"]')
  const lr = lbl ? lbl.getBoundingClientRect() : null
  return {
    box: [Math.round(r.width * 100) / 100, Math.round(r.height * 100) / 100],
    wrap: lr ? [Math.round(lr.width * 100) / 100, Math.round(lr.height * 100) / 100] : null,
    ownsCentre: true,
    up: run(0, -1), down: run(0, 1), left: run(-1, 0), right: run(1, 0),
  }
}

async function measure(page, variant, width) {
  const html = buildHtml(variant)
  const file = join(OUT_DIR, `${variant}.html`)
  writeFileSync(file, html)
  await page.setViewportSize({ width, height: 900 })
  await page.goto('file://' + file)
  await page.waitForLoadState('load')

  // 🚨 Assert the layout viewport really is `width` before believing anything.
  // A file:// page without a viewport meta lays out at 980px and silently
  // activates every `md:` revert at a 390px screen (#1009).
  const clientWidth = await page.evaluate(() => document.documentElement.clientWidth)
  if (clientWidth !== width) {
    throw new Error(`layout viewport is ${clientWidth}, expected ${width} — measurement is meaningless`)
  }

  const scrollW = await page.evaluate(() => document.documentElement.scrollWidth)

  // 🚨 Document integrity. A `<select>` inside a case's own `note`/`site` string
  // was once pasted raw into the heading, and the parser opened a real element
  // that swallowed the case below it — one probe came back MISSING and its
  // neighbour measured a width it never has. Counting the probes catches ANY
  // shape of corrupted markup, not just that one, and it catches it here rather
  // than as a confusing per-case result 200 lines down.
  const probes = await page.evaluate(() => document.querySelectorAll('[data-probe]').length)
  const expectedProbes = ALL.reduce((n, c) => n + caseCount(c), 0)
  if (probes !== expectedProbes) {
    throw new Error(
      `the page has ${probes} probes, cases.mjs declares ${expectedProbes} — ` +
        `the document is malformed (an unescaped tag in a case string?), so every ` +
        `measurement below is untrustworthy`,
    )
  }

  // Positive control on the stylesheet: a class only this harness uses must be
  // in the compiled sheet, or Tailwind never scanned the harness and every
  // element is unstyled — which reads exactly like "unchanged".
  const styled = await page.evaluate(() => {
    const el = document.querySelector('[data-probe]')
    return el ? getComputedStyle(el).borderTopWidth : null
  })

  const out = {}
  for (const c of ALL) {
    for (let i = 0; i < caseCount(c); i++) {
      const key = `${c.id}:${i}`
      out[key] = await page.evaluate(PROBE, key)
    }
  }

  // A slop is transparent and paints OVER whatever is beside it. Every
  // neighbour that is itself a control must still own EVERY pixel of its own
  // box — not just its centre. Probing only the centre was the first version
  // of this check and it stayed green while a slop ate 2.5px off an <input>'s
  // top edge: a real overhang, invisible to a centre-only probe, and exactly
  // the "unmeasured reads as unchanged" shape this whole file exists against.
  const neighbours = await page.evaluate(() => {
    const bad = []
    for (const el of document.querySelectorAll('[data-neighbour]')) {
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      let stolen = 0, total = 0
      for (let y = Math.ceil(r.top); y < r.bottom; y++) {
        for (const x of [r.left + 2, r.left + r.width / 2, r.right - 2]) {
          total++
          if (document.elementFromPoint(Math.round(x), y) !== el) stolen++
        }
      }
      if (stolen > 0) bad.push(`${el.dataset.neighbour} (${stolen}/${total} sampled points stolen)`)
    }
    return bad
  })

  // 🚨 An item taller than its own track is the TabsList coupling #1012 hit:
  // `h-[calc(100%-1px)]` inside an `h-9` list, so a min-height on the item
  // alone overflows and the fix has to size the PARENT. Same shape for a
  // ToggleGroup that carries `h-8`.
  const groups = await page.evaluate(() => {
    const bad = []
    for (const g of document.querySelectorAll('[data-group]')) {
      const gr = g.getBoundingClientRect()
      for (const item of g.children) {
        const ir = item.getBoundingClientRect()
        if (ir.height > gr.height + 0.5) {
          bad.push(`${g.dataset.group}: item ${Math.round(ir.height)}px overflows its ${Math.round(gr.height)}px track`)
          break
        }
      }
    }
    return bad
  })

  return { clientWidth, scrollW, styled, out, neighbours, groups }
}

/** Click each control's label region and assert it fires exactly once. */
async function clickOnce(page, variant, width) {
  const file = join(OUT_DIR, `${variant}.html`)
  await page.setViewportSize({ width, height: 900 })
  await page.goto('file://' + file)
  const bad = []
  const tested = []
  // Sized cases are plain <button>s with no forwarding label — there is nothing
  // to double-fire, so they are excluded from the count rather than silently
  // skipped by a `continue` that would also hide a real miss.
  // …and so are the few whose <label> has no area to donate in the first place:
  // a bare select column is a <label> wrapped tight around a 16px checkbox with
  // no text beside it, so its box IS the control's box and there is no "inside
  // the label but outside the control" point to click. That has to be DECLARED
  // (`noLabelRegion`), not inferred from a missing target — inferring it is how
  // a case that genuinely stops donating its area would disappear from this
  // count without a word, which is the failure the report below exists for.
  const clickable = ALL.filter((c) => !c.sized && !c.noLabelRegion)
  for (const c of clickable) {
    const key = `${c.id}:0`
    const target = await page.evaluate((probe) => {
      const el = document.querySelector('[data-probe="' + probe + '"]')
      if (!el) return null
      const lbl = el.closest('label') ??
        document.querySelector('label[for="' + el.id + '"]')
      if (!lbl) return null
      lbl.scrollIntoView({ block: 'center' })
      const r = lbl.getBoundingClientRect()
      const er = el.getBoundingClientRect()
      // A point inside the label but OUTSIDE the control — the pixels the
      // label is there to donate. `CandidateCard` is the case that matters:
      // its <label> both wraps the control AND carries `htmlFor`, so if any
      // engine ran both associations it would toggle twice and read as a
      // checkbox that will not stay ticked.
      const cy = Math.round(r.top + r.height / 2)
      for (const x of [r.right - 4, r.left + 4, r.left + r.width / 2]) {
        const xi = Math.round(x)
        if (xi < er.left - 2 || xi > er.right + 2 || cy < er.top - 2 || cy > er.bottom + 2) {
          return { x: xi, y: cy }
        }
      }
      return null
    }, key)
    if (!target) continue
    await page.evaluate(() => { window.__hits = {} })
    await page.mouse.click(target.x, target.y)
    const hits = await page.evaluate((k) => window.__hits[k] ?? 0, key)
    tested.push(c.id)
    if (hits !== 1) bad.push(`${key}: ${hits} activations from one label click`)
  }
  return { bad, tested, expected: clickable.length }
}

function fmt(m) {
  if (!m) return 'n/a'
  if (m.missing) return 'MISSING'
  if (!m.ownsCentre) return `box ${m.box[0]}x${m.box[1]} — DOES NOT OWN ITS OWN CENTRE`
  const h = m.up + m.down + 1
  const w = m.left + m.right + 1
  const wrap = m.wrap ? `, label ${m.wrap[0]}x${m.wrap[1]}` : ', no forwarding label'
  return `${w}x${h} reachable (box ${m.box[0]}x${m.box[1]}${wrap}, up ${m.up} / down ${m.down})`
}

const main = async () => {
  compileCss()
  const browser = await webkit.launch()
  const page = await browser.newPage({ deviceScaleFactor: 3, isMobile: true, hasTouch: true })

  const results = {}
  for (const width of [390, 1024]) {
    for (const variant of ['before', 'after']) {
      results[`${variant}@${width}`] = await measure(page, variant, width)
    }
  }

  const dbl = await clickOnce(page, 'after', 390)
  await browser.close()

  let fails = 0
  for (const width of [390, 1024]) {
    const b = results[`before@${width}`]
    const a = results[`after@${width}`]
    console.log(`\n================ ${width}px  (clientWidth ${a.clientWidth}, border ${a.styled}) ================`)
    console.log(`scrollWidth  before ${b.scrollW}  after ${a.scrollW}  ${b.scrollW === a.scrollW ? 'OK' : '*** CHANGED ***'}`)
    if (b.scrollW !== a.scrollW) fails++
    // Compare against BEFORE, not against zero. A rounded <input> loses its two
    // corner pixels to its own parent at any x=left+2 probe, in both variants —
    // an absolute "must be zero" assertion fails on geometry that predates this
    // PR and says nothing about it. What matters is whether the change stole
    // anything NEW.
    const nb = new Set(a.neighbours)
    for (const n of b.neighbours) nb.delete(n)
    console.log(
      nb.size === 0
        ? `neighbours   no pixels newly stolen from any neighbouring control  OK` +
          (b.neighbours.length ? `  (pre-existing, unchanged: ${b.neighbours.join('; ')})` : '')
        : '*** a slop stole a neighbour: ' + [...nb].join(', '),
    )
    fails += nb.size
    console.log(
      a.groups.length === 0
        ? 'tracks       no group item overflows its own track  OK'
        : '*** ' + a.groups.join('; '),
    )
    fails += a.groups.length
    for (const c of ALL) {
      console.log(`\n  ${c.id}${c.note ? '  — ' + c.note : ''}`)
      let controlCaughtOne = false
      for (let i = 0; i < caseCount(c); i++) {
        const k = `${c.id}:${i}`
        const bm = b.out[k], am = a.out[k]
        const grew = am.ownsCentre && bm.ownsCentre
          ? `${bm.up + bm.down + 1} -> ${am.up + am.down + 1}px tall`
          : ''
        console.log(`    [${i}] before: ${fmt(bm)}`)
        console.log(`        after : ${fmt(am)}   ${grew}`)

        const ok = am.ownsCentre && am.up + am.down + 1 >= 44
        if (c.expectFail) {
          // The positive control. At least one control in the stack has to keep
          // FAILING, or the harness has gone blind and every green above it
          // means nothing. (The LAST row of a stack always passes — it has no
          // neighbour below to lose to. That is the shape of the defect, not an
          // exemption from it.)
          if (width === 390 && !ok) {
            controlCaughtOne = true
            console.log('        control fails as designed — the plausible wrong fix, still visible')
          }
          continue
        }
        if (!am.ownsCentre) fails++
        if (width === 1024) {
          // Geometry must be byte-identical from `md` up — that is what every
          // `md:` revert in these constants exists to guarantee.
          //
          // The ONE family that cannot promise that is `TAP_SELECT_*`. Its
          // desktop half is a pinned `h-9`, not `min-h-0`, because `h-auto` on
          // a native select is the 23px row in WebKit — so a select that had no
          // explicit height today moves a few px on desktop, exactly the trade
          // #1004's PaginationFooter made. `desktopChangeOk` is how a case
          // DECLARES that, and it has teeth in both directions: an undeclared
          // change still fails, and a declared change that does NOT happen
          // fails too, because the declaration has gone stale and is now
          // hiding whatever moves next.
          const moved = JSON.stringify(bm.box) !== JSON.stringify(am.box)
          if (moved && !c.desktopChangeOk) {
            console.log(`        *** DESKTOP GEOMETRY CHANGED ***`)
            fails++
          } else if (moved) {
            console.log(
              `        desktop geometry changed BY DECLARATION: ` +
                `${bm.box.join('x')} -> ${am.box.join('x')} — ${c.desktopChangeOk}`,
            )
          } else if (c.desktopChangeOk) {
            console.log(
              `        *** declared desktopChangeOk but NOTHING MOVED — the declaration is stale ***`,
            )
            fails++
          }
          // The forwarding element's own box, which is where a missing `md:`
          // revert actually shows up — the control keeps its 16px while the
          // ROW silently grows to 44px on every desktop. (Skipped where the
          // before had no label at all: a <div> promoted to a <label> has no
          // "before" box to compare, and the box-equality check above already
          // proves the control itself did not move.)
          if (bm.wrap && JSON.stringify(bm.wrap) !== JSON.stringify(am.wrap)) {
            console.log(`        *** DESKTOP ROW CHANGED: label ${bm.wrap} -> ${am.wrap} ***`)
            fails++
          }
          // Reach may legitimately GROW on desktop where a <div> was promoted
          // to a <label> (the forwarding is structural, not breakpointed) —
          // the neighbour check above is what proves nothing was stolen. It
          // must never shrink.
          if (am.up + am.down < bm.up + bm.down) {
            console.log(`        *** DESKTOP REACH SHRANK ***`)
            fails++
          }
        } else if (!ok) {
          console.log(`        *** under 44px on the phone ***`)
          fails++
        }
      }
      if (c.expectFail && width === 390 && !controlCaughtOne) {
        console.log('    *** POSITIVE CONTROL PASSED — the harness can no longer see the defect ***')
        fails++
      }
    }
  }
  console.log('\n================ label click fires once ================')
  // 🚨 Report WHAT was clicked, not just that nothing failed. A `continue` that
  // skips every case reads exactly like a clean pass — the same silent-clean
  // failure mode the static guards keep hitting.
  console.log(`clicked ${dbl.tested.length}/${dbl.expected} label-bearing cases: ${dbl.tested.join(', ')}`)
  if (dbl.tested.length < dbl.expected) {
    console.log(`*** ${dbl.expected - dbl.tested.length} case(s) had no clickable label region and were NOT tested ***`)
    fails++
  }
  if (dbl.bad.length === 0) console.log('OK — every label click produced exactly one activation')
  else { for (const d of dbl.bad) console.log('*** ' + d); fails += dbl.bad.length }

  console.log(`\n${fails === 0 ? 'ALL CLEAR' : fails + ' PROBLEM(S)'}`)
  process.exit(fails === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(2) })
