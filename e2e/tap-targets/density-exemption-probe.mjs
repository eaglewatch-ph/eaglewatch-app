/**
 * The shapes in the mis-worded-density `tap-ok:` sweep whose answer is not
 * obvious from the class string. Each is built from the strings the files
 * actually ship, and each is measured with its REJECTED alternative alongside,
 * so "we picked this one" is a measurement and not a preference.
 *
 *  1. **OtherActivitiesDashboard's date `<Link>`** — a `flex flex-col` anchor
 *     with two stacked lines inside a `px-3 py-3` `<td>`, in a table that is
 *     the ONLY layout at every width. It already has a box (`flex`), so the
 *     constant binds on its own; the rejected arm puts `TAP_MD` on the `<td>`
 *     instead, which #1027 measured as a no-op on a table-cell and which must
 *     be shown to be one HERE before the anchor spelling is the one shipped.
 *
 *  2. **The "Photo" `<a>`** — an in-flow FLEX CHILD of a `flex flex-col
 *     items-center` stack. CSS blockifies it, so the guard's `HAS_BOX` demand
 *     is satisfied by the identity word `block` (#1103) — but #1039 measured
 *     that a `display:block` anchor HONOURS min-height and is TOP-ALIGNED.
 *     Measure both arms and ship the one that centres.
 *
 *  3. **RowActions' Edit `<Link>` + Delete `<button>`** — siblings in a `flex
 *     items-center justify-center gap-3` row. #1039: a `<button>` needs
 *     nothing but the constant; an `<a>` does. Both arms, same row.
 *
 *  4. **StatsTable's sort `<button>` in a `<th>`** — already `inline-flex
 *     items-center`. The whole cost of sizing it is ONE header row, which is
 *     the reason it is sized where the data rows below it are not.
 *
 *  5. **StatsTable's Idle `<button>` in a `<td>`** and
 *  6. **its row-action `<Link>` pair** (`mr-2` apart, flow content in a cell) —
 *     the per-row cost. The anchors' rejected arm is `TAP_MD` with no box,
 *     which #1023 measured at 18.84px because a non-replaced inline box
 *     ignores min-height outright.
 *
 *  7. **The "View →" `<Link>` in a shadcn `<TableCell>`** — the UIR
 *     compliance / guard-history / No-UIR-drill shape, verbatim including the
 *     primitive's own `p-2 align-middle whitespace-nowrap`.
 *
 *  8. **ApprovedUirDashboard's action `<Link>` + `<button>`** in a `flex
 *     items-center gap-2 flex-wrap` row — the flex-child case again, with
 *     `inline-flex` as the rejected arm: on a flex item it blockifies to
 *     `flex`, which IS a change, where `block` is the identity.
 *
 *  9. **PayrollGrid's hour-ledger `<a>`** — `tableLayout: fixed`, 60px
 *     columns, rowSpan-merged cells, 24 rows per day. This is the DECLINE, and
 *     a decline is only honest if the cost it names is measured: the arm puts
 *     `TAP_MD` on the anchor and reports what it does to the grid's height.
 *
 * Every case is measured at 390 AND 1024, and the 1024 numbers are asserted
 * byte-identical to pristine — that is what the `md:` half of each constant is
 * for, and it is the whole basis on which these were sized rather than
 * exempted.
 *
 * Run: node e2e/tap-targets/density-exemption-probe.mjs
 */
import { webkit } from 'playwright'
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const TAP_MD = 'min-h-[44px] md:min-h-0 touch-manipulation'

// ---- 1 + 2. OtherActivitiesDashboard, verbatim ---------------------------
const DATE_A = 'flex flex-col leading-tight text-blue-600 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 rounded'
const PHOTO_A = 'text-xs text-blue-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 rounded'
const EDIT_A = 'text-xs text-blue-600 hover:underline'
const DEL_BTN = 'text-xs text-red-600 hover:underline disabled:opacity-40'
const other = (id, dateCls, dateTdCls, photoCls, editCls, delCls) => `
<div id="${id}-wrap" class="rounded-xl border border-gray-200 bg-white">
 <div id="${id}-scroll" class="overflow-x-auto overscroll-x-contain">
  <table id="${id}" class="w-full text-sm">
    <thead class="text-white text-xs font-semibold uppercase tracking-widest" style="background:#0F172A"><tr>
      <th class="text-center px-3 py-3 align-middle" style="min-width:110px">Date / Time Submitted</th>
      <th class="text-center px-3 py-3 align-middle" style="min-width:90px">Category</th>
      <th class="text-center px-3 py-3 align-middle" style="min-width:100px">Description</th>
      <th class="text-center px-3 py-3 align-middle">Action</th>
    </tr></thead>
    <tbody class="divide-y divide-gray-100">
      <tr id="${id}-row" class="hover:bg-gray-50">
        <td id="${id}-datetd" class="${dateTdCls}">
          <a id="${id}-date" href="#" class="${dateCls}"><span>Sep 11, 2026</span><span class="tabular-nums">08:41 AM</span></a>
        </td>
        <td class="px-3 py-3"><span class="inline-flex px-2.5 py-1 rounded-full text-xs font-medium border bg-gray-100">Coordination</span></td>
        <td class="px-3 py-3 text-gray-600 max-w-xs"><p class="line-clamp-2">Coordinated with the branch manager on the CCTV request.</p></td>
        <td class="px-3 py-3 text-center">
          <div class="flex flex-col items-center gap-1">
            <a id="${id}-photo" href="#" class="${photoCls}">Photo</a>
            <div class="flex items-center justify-center gap-3">
              <a id="${id}-edit" href="#" class="${editCls}">Edit</a>
              <button id="${id}-del" class="${delCls}">Delete</button>
            </div>
          </div>
        </td>
      </tr>
    </tbody>
  </table>
 </div>
</div>`

// ---- 4 + 5 + 6. StatsTable, verbatim ------------------------------------
const TH_BTN = 'inline-flex items-center gap-0.5 hover:text-gray-900 text-gray-900'
const IDLE_BTN = 'underline decoration-dotted underline-offset-2 hover:text-blue-700'
const ACT_A = 'text-blue-700 hover:underline'
const stats = (id, thBtnCls, idleCls, gridCls, detailCls) => `
<div class="rounded-xl border border-gray-200 bg-white"><div id="${id}-scroll" class="overflow-x-auto">
  <table id="${id}" class="w-full text-xs">
    <thead class="bg-gray-50"><tr id="${id}-hrow">
      <th class="px-2 py-2 font-semibold text-gray-600 whitespace-nowrap text-left"><button id="${id}-th" class="${thBtnCls}">Security Assistant<span class="text-[9px] w-2">&#9650;</span></button></th>
      <th class="px-2 py-2 font-semibold text-gray-600 whitespace-nowrap text-right"><button class="${thBtnCls}">Duties<span class="text-[9px] w-2"></span></button></th>
      <th class="px-2 py-2 font-semibold text-gray-600 whitespace-nowrap text-right"><button class="${thBtnCls}">Idle<span class="text-[9px] w-2"></span></button></th>
      <th class="px-2 py-2"></th>
    </tr></thead>
    <tbody>
      <tr id="${id}-row" class="border-t border-gray-100 hover:bg-gray-50">
        <td class="px-2 py-2 font-medium text-gray-900 whitespace-nowrap">DELA CRUZ, JUAN</td>
        <td class="px-2 py-2 text-right tabular-nums">14</td>
        <td class="px-2 py-2 text-right tabular-nums"><button id="${id}-idle" class="${idleCls}">3h 20m</button></td>
        <td class="px-2 py-2 whitespace-nowrap"><a id="${id}-grid" href="#" class="${gridCls}">Grid</a><a id="${id}-detail" href="#" class="${detailCls}">Detail</a></td>
      </tr>
    </tbody>
  </table>
</div></div>`

// ---- 7. the shadcn TableCell "View ->" link ------------------------------
const TD_BASE = 'p-2 align-middle whitespace-nowrap'
const VIEW_A = 'text-xs text-blue-600 hover:text-blue-700 font-medium'
const viewCell = (id, aCls) => `
<table class="w-full caption-bottom text-sm"><tbody><tr id="${id}-row" class="border-b transition-colors">
  <td class="${TD_BASE}"><p class="font-medium text-gray-900 text-sm">DELA CRUZ, JUAN</p></td>
  <td class="${TD_BASE} text-gray-600 text-xs">Alpha Detachment</td>
  <td class="${TD_BASE}"><a id="${id}" href="#" class="${aCls}">View &rarr;</a></td>
</tr></tbody></table>`

// ---- 8. ApprovedUirDashboard's action row (flex children) ----------------
const APPR_A = 'text-xs text-blue-600 hover:text-blue-700 font-medium'
const APPR_B = 'text-xs text-amber-600 hover:text-amber-700 font-medium disabled:opacity-50'
const apprCell = (id, aCls, bCls) => `
<table class="w-full caption-bottom text-sm"><tbody><tr id="${id}-row" class="border-b"><td class="${TD_BASE}">
  <div class="flex items-center gap-2 flex-wrap">
    <a id="${id}-a" href="#" class="${aCls}">View &rarr;</a>
    <button id="${id}-b" class="${bCls}">&#8629; Return to Pending</button>
  </div>
</td></tr></tbody></table>`

// ---- 9. PayrollGrid's hour ledger ---------------------------------------
const LEDGER_A = 'block w-full px-1.5 py-0.5 text-xs leading-tight break-words whitespace-normal hover:underline'
const CHIP_B = 'mt-0.5 inline-block rounded px-1 py-px text-[10px] leading-tight font-medium bg-gray-200 text-gray-700'
const EXTRA_A = 'hover:underline'
const HOURS = 12
// Column 0 is the rowSpan=4 shape (a four-hour duty block, what the ledger is
// mostly made of); column 1 is the rowSpan=1 shape (a one-hour entry), which is
// the honest worst case for a floor on the anchor inside it.
const ledger = (id, aCls, chipCls, extraCls) => `
<div class="rounded-xl border border-gray-200 bg-white overflow-hidden"><div id="${id}-scroll" class="overflow-x-auto">
  <table id="${id}" class="text-xs border-collapse w-full" style="table-layout:fixed">
    <thead><tr class="bg-slate-900 text-white">
      <th class="px-2 py-2 border border-slate-700 text-left whitespace-nowrap" style="width:90px;min-width:90px">Hour</th>
      ${Array.from({ length: 4 }, (_, i) => `<th class="px-1 py-2 border border-slate-700 font-semibold text-center whitespace-nowrap" style="min-width:60px">Sep ${i + 1}</th>`).join('')}
    </tr></thead>
    <tbody>
      ${Array.from({ length: HOURS }, (_, h) => `<tr>
        <td class="px-2 py-1 border border-gray-200 text-left whitespace-nowrap">${String(h).padStart(2, '0')}:00</td>
        ${h % 4 === 0
          ? `<td ${h === 0 ? `id="${id}-cell4"` : ''} rowspan="4" class="border border-gray-200 text-center bg-emerald-50 relative group align-middle"><a ${h === 0 ? `id="${id}-a4"` : ''} href="#" class="${aCls}">DMC</a><button ${h === 0 ? `id="${id}-chip"` : ''} class="${chipCls}">via payroll</button></td>`
          : ''}
        <td ${h === 0 ? `id="${id}-cell1"` : ''} class="border border-gray-200 text-center bg-amber-50 relative group align-middle"><a ${h === 0 ? `id="${id}-a1"` : ''} href="#" class="${aCls}">OT</a><div class="block w-full px-1.5 py-0.5 text-[10px] leading-tight break-words whitespace-normal border-t border-current/20"><a ${h === 0 ? `id="${id}-extra"` : ''} href="#" class="${extraCls}">cover-up</a></div></td>
        <td class="border border-gray-200 text-center"></td>
        <td class="border border-gray-200 text-center"></td>
      </tr>`).join('')}
    </tbody>
  </table>
</div></div>`

const dir = 'e2e/tap-targets/de-probe'
mkdirSync(dir, { recursive: true })
writeFileSync(
  join(dir, 'de.html'),
  `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="./de.css"></head><body style="margin:0">
${other('oa-pristine', DATE_A, 'px-3 py-3 whitespace-nowrap text-xs', PHOTO_A, EDIT_A, DEL_BTN)}
${other('oa-shipped', `${DATE_A.replace('flex flex-col', 'flex flex-col justify-center')} ${TAP_MD}`, 'px-3 py-3 whitespace-nowrap text-xs', `${PHOTO_A} flex items-center justify-center ${TAP_MD}`, `${EDIT_A} flex items-center ${TAP_MD}`, `${DEL_BTN} ${TAP_MD}`)}
${other('oa-rejected', DATE_A, `px-3 py-3 whitespace-nowrap text-xs ${TAP_MD}`, `${PHOTO_A} block ${TAP_MD}`, `${EDIT_A} block ${TAP_MD}`, DEL_BTN)}
${stats('st-pristine', TH_BTN, IDLE_BTN, `${ACT_A} mr-2`, ACT_A)}
${stats('st-shipped', `${TH_BTN} ${TAP_MD}`, `${IDLE_BTN} ${TAP_MD}`, `${ACT_A} mr-2 inline-flex items-center md:inline ${TAP_MD}`, `${ACT_A} inline-flex items-center md:inline ${TAP_MD}`)}
${stats('st-rejected', TH_BTN, IDLE_BTN, `${ACT_A} mr-2 ${TAP_MD}`, `${ACT_A} ${TAP_MD}`)}
${viewCell('vw-pristine', VIEW_A)}
${viewCell('vw-shipped', `${VIEW_A} inline-flex items-center md:inline ${TAP_MD}`)}
${viewCell('vw-rejected', `${VIEW_A} ${TAP_MD}`)}
${apprCell('ap-pristine', APPR_A, APPR_B)}
${apprCell('ap-shipped', `${APPR_A} block ${TAP_MD}`, `${APPR_B} ${TAP_MD}`)}
${apprCell('ap-rejected', `${APPR_A} inline-flex ${TAP_MD}`, `${APPR_B} ${TAP_MD}`)}
${ledger('pg-pristine', LEDGER_A, CHIP_B, EXTRA_A)}
${ledger('pg-sized', `${LEDGER_A} ${TAP_MD}`, `${CHIP_B} ${TAP_MD}`, `${EXTRA_A} inline-flex items-center md:inline ${TAP_MD}`)}
</body></html>`,
)
writeFileSync(join(dir, 'de-in.css'), '@import "tailwindcss";\n@source "./de.html";\n')
execSync(`npx @tailwindcss/cli -i ${join(dir, 'de-in.css')} -o ${join(dir, 'de.css')}`, { stdio: 'pipe' })
const css = readFileSync(join(dir, 'de.css'), 'utf8')
// Self-test the sheet before believing any number: a class Tailwind never
// emitted measures exactly like a class that had no effect.
for (const needle of [/min-height:\s*44px/, /touch-action/, /display:\s*inline-flex/, /flex-direction:\s*column/]) {
  if (!needle.test(css)) {
    console.error(`✖ compiled sheet is missing ${needle} — the probe would measure nothing`)
    process.exit(1)
  }
}

const browser = await webkit.launch()
const R = {}
for (const width of [390, 1024]) {
  const page = await browser.newPage({ viewport: { width, height: 6000 } })
  await page.goto('file://' + process.cwd() + '/' + dir + '/de.html')
  const cw = await page.evaluate(() => document.documentElement.clientWidth)
  if (cw !== width) { console.error(`✖ clientWidth ${cw} != ${width} — no viewport meta`); process.exit(1) }
  R[width] = await page.evaluate(() => {
    const b = (id) => {
      const el = document.getElementById(id)
      if (!el) return null
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return { w: +r.width.toFixed(2), h: +r.height.toFixed(2), x: +r.x.toFixed(2), y: +r.y.toFixed(2), disp: cs.display }
    }
    const tableOf = (id) => {
      const t = document.getElementById(id)
      const sc = document.getElementById(id + '-scroll')
      return { h: +t.getBoundingClientRect().height.toFixed(2), scrollW: sc.scrollWidth, clientW: sc.clientWidth }
    }
    const oa = (id) => ({
      date: b(id + '-date'), photo: b(id + '-photo'), edit: b(id + '-edit'), del: b(id + '-del'),
      row: b(id + '-row'), table: tableOf(id),
      // where does the date anchor's FIRST line sit inside its own box?
      dateTextTop: (() => {
        const a = document.getElementById(id + '-date')
        const s = a.firstElementChild.getBoundingClientRect()
        return +(s.y - a.getBoundingClientRect().y).toFixed(2)
      })(),
      photoTextTop: (() => {
        const a = document.getElementById(id + '-photo')
        const r = a.getBoundingClientRect()
        const range = document.createRange(); range.selectNodeContents(a)
        return +(range.getBoundingClientRect().y - r.y).toFixed(2)
      })(),
    })
    const st = (id) => ({
      th: b(id + '-th'), hrow: b(id + '-hrow'), idle: b(id + '-idle'),
      grid: b(id + '-grid'), detail: b(id + '-detail'), row: b(id + '-row'), table: tableOf(id),
    })
    return {
      oaPristine: oa('oa-pristine'), oaShipped: oa('oa-shipped'), oaRejected: oa('oa-rejected'),
      stPristine: st('st-pristine'), stShipped: st('st-shipped'), stRejected: st('st-rejected'),
      vwPristine: b('vw-pristine'), vwShipped: b('vw-shipped'), vwRejected: b('vw-rejected'),
      vwRowP: b('vw-pristine-row'), vwRowS: b('vw-shipped-row'),
      apPristineA: b('ap-pristine-a'), apShippedA: b('ap-shipped-a'), apRejectedA: b('ap-rejected-a'),
      apPristineB: b('ap-pristine-b'), apShippedB: b('ap-shipped-b'),
      apRowP: b('ap-pristine-row'), apRowS: b('ap-shipped-row'),
      pgPristine: { a4: b('pg-pristine-a4'), a1: b('pg-pristine-a1'), chip: b('pg-pristine-chip'), extra: b('pg-pristine-extra'), cell4: b('pg-pristine-cell4'), cell1: b('pg-pristine-cell1'), table: tableOf('pg-pristine') },
      pgSized: { a4: b('pg-sized-a4'), a1: b('pg-sized-a1'), chip: b('pg-sized-chip'), extra: b('pg-sized-extra'), cell4: b('pg-sized-cell4'), cell1: b('pg-sized-cell1'), table: tableOf('pg-sized') },
      docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth,
    }
  })
  await page.close()
}
await browser.close()

const ok = (x) => (x ? '✔' : '✖ FAIL')
let fails = 0
const A = (cond, msg) => { if (!cond) fails++; console.log(`  ${ok(cond)} ${msg}`) }

for (const w of [390, 1024]) {
  const r = R[w]
  console.log(`\n  ===== ${w}px =====`)
  console.log(`  OA date <a>       pristine ${r.oaPristine.date.w}x${r.oaPristine.date.h} (text top ${r.oaPristine.dateTextTop})   SHIPPED ${r.oaShipped.date.w}x${r.oaShipped.date.h} (text top ${r.oaShipped.dateTextTop})   rejected(TAP_MD on the <td>) ${r.oaRejected.date.h}`)
  console.log(`  OA Photo <a>      pristine ${r.oaPristine.photo.w}x${r.oaPristine.photo.h} ${r.oaPristine.photo.disp} (text top ${r.oaPristine.photoTextTop})   SHIPPED(flex) ${r.oaShipped.photo.w}x${r.oaShipped.photo.h} ${r.oaShipped.photo.disp} (text top ${r.oaShipped.photoTextTop})   alt(block) ${r.oaRejected.photo.w}x${r.oaRejected.photo.h} ${r.oaRejected.photo.disp} (text top ${r.oaRejected.photoTextTop})`)
  console.log(`  OA Edit <a>       pristine ${r.oaPristine.edit.h}   SHIPPED(flex) ${r.oaShipped.edit.h} ${r.oaShipped.edit.disp}   alt(block) ${r.oaRejected.edit.h} ${r.oaRejected.edit.disp}`)
  console.log(`  OA Delete <btn>   pristine ${r.oaPristine.del.h} ${r.oaPristine.del.disp}   SHIPPED ${r.oaShipped.del.h}`)
  console.log(`  OA row / table    pristine row ${r.oaPristine.row.h} table ${r.oaPristine.table.h} scrollW ${r.oaPristine.table.scrollW}   SHIPPED row ${r.oaShipped.row.h} table ${r.oaShipped.table.h} scrollW ${r.oaShipped.table.scrollW}`)
  console.log(`  ST sort <button>  pristine ${r.stPristine.th.h} (header row ${r.stPristine.hrow.h})   SHIPPED ${r.stShipped.th.h} (header row ${r.stShipped.hrow.h})`)
  console.log(`  ST idle <button>  pristine ${r.stPristine.idle.h} ${r.stPristine.idle.disp}   SHIPPED ${r.stShipped.idle.h}`)
  console.log(`  ST Grid/Detail <a> pristine ${r.stPristine.grid.h}/${r.stPristine.detail.h} ${r.stPristine.grid.disp}   SHIPPED ${r.stShipped.grid.h}/${r.stShipped.detail.h} ${r.stShipped.grid.disp}   rejected(no box) ${r.stRejected.grid.h} ${r.stRejected.grid.disp}`)
  console.log(`  ST data row       pristine ${r.stPristine.row.h}   SHIPPED ${r.stShipped.row.h}   (table scrollW ${r.stPristine.table.scrollW} -> ${r.stShipped.table.scrollW})`)
  console.log(`  View -> <a>       pristine ${r.vwPristine.w}x${r.vwPristine.h} ${r.vwPristine.disp}   SHIPPED ${r.vwShipped.w}x${r.vwShipped.h} ${r.vwShipped.disp}   rejected(no box) ${r.vwRejected.h} ${r.vwRejected.disp}   row ${r.vwRowP.h} -> ${r.vwRowS.h}`)
  console.log(`  Approved <a>      pristine ${r.apPristineA.w}x${r.apPristineA.h} ${r.apPristineA.disp}   SHIPPED(block) ${r.apShippedA.w}x${r.apShippedA.h} ${r.apShippedA.disp}   rejected(inline-flex) ${r.apRejectedA.w}x${r.apRejectedA.h} ${r.apRejectedA.disp}`)
  console.log(`  Approved <btn>    pristine ${r.apPristineB.h}   SHIPPED ${r.apShippedB.h}   row ${r.apRowP.h} -> ${r.apRowS.h}`)
  console.log(`  PG rowSpan=4 <a>  pristine ${r.pgPristine.a4.h} (cell ${r.pgPristine.cell4.h})   SIZED ${r.pgSized.a4.h} (cell ${r.pgSized.cell4.h})`)
  console.log(`  PG rowSpan=1 <a>  pristine ${r.pgPristine.a1.h} (cell ${r.pgPristine.cell1.h})   SIZED ${r.pgSized.a1.h} (cell ${r.pgSized.cell1.h})`)
  console.log(`  PG chip <button>  pristine ${r.pgPristine.chip.w}x${r.pgPristine.chip.h}   SIZED ${r.pgSized.chip.w}x${r.pgSized.chip.h}`)
  console.log(`  PG extra <a>      pristine ${r.pgPristine.extra.h} ${r.pgPristine.extra.disp}   SIZED ${r.pgSized.extra.h} ${r.pgSized.extra.disp}`)
  console.log(`  PG grid           pristine ${r.pgPristine.table.h}px scrollW ${r.pgPristine.table.scrollW}   SIZED ${r.pgSized.table.h}px scrollW ${r.pgSized.table.scrollW}`)
}

const p = R[390], d = R[1024]
console.log('\n  --- the calls this sweep made (390px) ---')
A(p.oaShipped.date.h >= 44, `OA date link reaches 44px (${p.oaPristine.date.h} -> ${p.oaShipped.date.h})`)
A(Math.abs(p.oaRejected.date.h - p.oaPristine.date.h) < 0.5, `REJECTED TAP_MD on the <td> really is a NO-OP, so the anchor is where it has to go (${p.oaRejected.date.h} vs ${p.oaPristine.date.h})`)
A(p.oaShipped.photo.h >= 44 && p.oaShipped.photoTextTop > p.oaRejected.photoTextTop, `Photo link: flex centres its text (top ${p.oaShipped.photoTextTop}) where the block arm top-aligns it (top ${p.oaRejected.photoTextTop})`)
A(p.oaShipped.edit.h >= 44 && p.oaShipped.del.h >= 44, `RowActions Edit + Delete both reach 44px (${p.oaPristine.edit.h}/${p.oaPristine.del.h} -> ${p.oaShipped.edit.h}/${p.oaShipped.del.h})`)
A(p.oaShipped.table.scrollW === p.oaPristine.table.scrollW, `OA table gains no horizontal width (${p.oaPristine.table.scrollW} -> ${p.oaShipped.table.scrollW})`)
A(p.stShipped.th.h >= 44, `StatsTable sort button reaches 44px (${p.stPristine.th.h} -> ${p.stShipped.th.h})`)
A(p.stShipped.idle.h >= 44, `StatsTable Idle button reaches 44px (${p.stPristine.idle.h} -> ${p.stShipped.idle.h})`)
A(p.stShipped.grid.h >= 44 && p.stShipped.detail.h >= 44, `StatsTable Grid/Detail links reach 44px (${p.stPristine.grid.h} -> ${p.stShipped.grid.h})`)
A(p.stRejected.grid.h < 20, `REJECTED: the same links with TAP_MD and NO box stay an inline box that ignores min-height (${p.stRejected.grid.h}px)`)
A(p.stShipped.table.scrollW === p.stPristine.table.scrollW, `StatsTable gains no horizontal width (${p.stPristine.table.scrollW} -> ${p.stShipped.table.scrollW})`)
A(p.vwShipped.h >= 44, `"View →" link reaches 44px in a shadcn <TableCell> (${p.vwPristine.h} -> ${p.vwShipped.h})`)
A(p.vwRejected.h < 20, `REJECTED: the same link with no box ignores the min-height (${p.vwRejected.h}px)`)
A(p.apShippedA.h >= 44 && p.apShippedB.h >= 44, `Approved-UIR action link + button reach 44px (${p.apPristineA.h}/${p.apPristineB.h} -> ${p.apShippedA.h}/${p.apShippedB.h})`)
A(Math.abs(p.apShippedA.w - p.apPristineA.w) < 0.5, `…and the flex-child `+'`block`'+` is the identity — the link's WIDTH does not move (${p.apPristineA.w} -> ${p.apShippedA.w})`)
A(Math.abs(p.apRejectedA.w - p.apPristineA.w) > 0.5 || p.apRejectedA.disp !== p.apPristineA.disp, `…where the rejected `+'`inline-flex`'+` blockifies to ${p.apRejectedA.disp} — a real change (${p.apRejectedA.w}x${p.apRejectedA.h})`)
console.log('\n  --- PayrollGrid: what a floor on the hour ledger actually costs (390px) ---')
A(p.pgSized.a4.h >= 44 && p.pgSized.cell4.h > p.pgPristine.cell4.h * 2, `the rowSpan=4 cell does NOT absorb the floor — its four sibling hour-rows each grow, so the merged cell grows with them (${p.pgPristine.cell4.h} -> ${p.pgSized.cell4.h}px). A fixture whose every column is rowSpan=4 measures this as free; that is the fixture being wrong, not the cost being absent.`)
A(p.pgSized.a1.h >= 44, `the rowSpan=1 anchor reaches 44px (${p.pgPristine.a1.h} -> ${p.pgSized.a1.h})`)
A(p.pgSized.chip.w >= 44 || p.pgSized.chip.h >= 44, `the cover-up pay chip reaches 44px (${p.pgPristine.chip.w}x${p.pgPristine.chip.h} -> ${p.pgSized.chip.w}x${p.pgSized.chip.h})`)
A(p.pgSized.extra.h >= 44, `the nested cover-up <a> reaches 44px with the inline-box triple (${p.pgPristine.extra.h} -> ${p.pgSized.extra.h})`)
A(p.pgSized.table.scrollW === p.pgPristine.table.scrollW, `the fixed 60px columns are unchanged — scrollWidth ${p.pgPristine.table.scrollW} -> ${p.pgSized.table.scrollW}`)
console.log(`  GRID HEIGHT: ${p.pgPristine.table.h} -> ${p.pgSized.table.h}px (${(p.pgSized.table.h / p.pgPristine.table.h).toFixed(2)}x) over 12 hour-rows`)
A(p.pgSized.table.h > p.pgPristine.table.h * 2, `THE DECLINE IS REAL: a floor on the ledger controls more than DOUBLES the grid on a phone (${p.pgPristine.table.h} -> ${p.pgSized.table.h}px over 12 of the ledger's 24 hour-rows)`)

console.log('\n  --- desktop parity at 1024 (every constant reverts) ---')
const pairs = [
  ['OA date link h', d.oaPristine.date.h, d.oaShipped.date.h],
  ['OA date link w', d.oaPristine.date.w, d.oaShipped.date.w],
  ['OA Photo link h', d.oaPristine.photo.h, d.oaShipped.photo.h],
  ['OA Photo link w', d.oaPristine.photo.w, d.oaShipped.photo.w],
  ['OA Edit link h', d.oaPristine.edit.h, d.oaShipped.edit.h],
  ['OA Delete button h', d.oaPristine.del.h, d.oaShipped.del.h],
  ['OA row h', d.oaPristine.row.h, d.oaShipped.row.h],
  ['OA table h', d.oaPristine.table.h, d.oaShipped.table.h],
  ['ST sort button h', d.stPristine.th.h, d.stShipped.th.h],
  ['ST header row h', d.stPristine.hrow.h, d.stShipped.hrow.h],
  ['ST idle button h', d.stPristine.idle.h, d.stShipped.idle.h],
  ['ST Grid link h', d.stPristine.grid.h, d.stShipped.grid.h],
  ['ST Grid link w', d.stPristine.grid.w, d.stShipped.grid.w],
  ['ST Detail link x', d.stPristine.detail.x, d.stShipped.detail.x],
  ['ST data row h', d.stPristine.row.h, d.stShipped.row.h],
  ['View link h', d.vwPristine.h, d.vwShipped.h],
  ['View link w', d.vwPristine.w, d.vwShipped.w],
  ['View row h', d.vwRowP.h, d.vwRowS.h],
  ['Approved link h', d.apPristineA.h, d.apShippedA.h],
  ['Approved link w', d.apPristineA.w, d.apShippedA.w],
  ['Approved button h', d.apPristineB.h, d.apShippedB.h],
  ['Approved row h', d.apRowP.h, d.apRowS.h],
  ['PG rowSpan=4 anchor h', d.pgPristine.a4.h, d.pgSized.a4.h],
  ['PG rowSpan=1 anchor h', d.pgPristine.a1.h, d.pgSized.a1.h],
  ['PG chip w', d.pgPristine.chip.w, d.pgSized.chip.w],
  ['PG chip h', d.pgPristine.chip.h, d.pgSized.chip.h],
  ['PG extra link h', d.pgPristine.extra.h, d.pgSized.extra.h],
  ['PG grid h', d.pgPristine.table.h, d.pgSized.table.h],
]
for (const [name, a, b] of pairs) A(Math.abs(a - b) < 0.5, `${name}: ${a} -> ${b}`)

console.log(`\n  ${fails === 0 ? '✔ ALL CLEAR' : `✖ ${fails} FAILED`}`)
process.exit(fails === 0 ? 0 : 1)
