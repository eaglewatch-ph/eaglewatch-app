// scripts/guides/capture/inspections-admin.mjs
//
// The Post Inspections admin guide's figures and its two sample PDFs, from the
// guide world's Harborview Exchange (world/inspections.mjs), signed in as the
// guide admin. (The two phone figures live in inspections-portal.mjs.)
//
//   compliance-overview / -matrix / -scorecards   Compliance tab and two clips of it
//   drawer-submission                            one filing's detail drawer (late turnover + incomplete equipment)
//   drawer-cell-list                             the Tower 2 / day-shift cell with 10 filings, two ticked (bulk bar)
//   findings-worklist / -bulk-bar / -undo-toast  Findings tab; the last one APPLIES "Mark reviewed" to three
//                                                rows and then presses Undo, so the data ends as seeded
//   export-menu                                  top right of the Compliance tab, the export menu open
//   detachments-cards / detachment-settings      Detachments tab and Harborview's settings page
//   sample-client-report.pdf / sample-internal-ops-record.pdf   the app's own exports for the current cut-off
//
// The drawer's map is an OpenStreetMap iframe in the app; it is answered here with a
// drawn stand-in (blocks and a pin, no street names) so the figure never depends on the
// network and never shows a real place.

import fs from 'node:fs'
import path from 'node:path'
import { DETACHMENTS, GUIDE_ADMIN, addDays, cutoffOf, todayPHT } from '../guide-world.mjs'
import { ASSIGNMENT_IDS, storyFor } from '../world/inspections.mjs'

const BASE_PATH = '/dashboard/admin/reports/post-inspections'

const MAP_HTML = `<!doctype html><html><body style="margin:0;background:#e9eef3;overflow:hidden">
<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 480 240" preserveAspectRatio="xMidYMid slice">
<rect width="480" height="240" fill="#e9eef3"/>
<g fill="#d5dde5"><rect x="12" y="14" width="130" height="70" rx="4"/><rect x="160" y="14" width="150" height="70" rx="4"/><rect x="330" y="14" width="138" height="70" rx="4"/>
<rect x="12" y="104" width="90" height="120" rx="4"/><rect x="120" y="104" width="190" height="52" rx="4"/><rect x="330" y="104" width="138" height="120" rx="4"/><rect x="120" y="176" width="190" height="48" rx="4"/></g>
<g fill="#cfe3cf"><rect x="326" y="100" width="6" height="6"/></g>
<path d="M0 94 H480 M150 0 V240 M320 0 V240" stroke="#fff" stroke-width="10" fill="none"/>
<path d="M240 92 c-12 0 -20 8 -20 19 c0 14 20 33 20 33 s20 -19 20 -33 c0 -11 -8 -19 -20 -19z" fill="#d23a3a" stroke="#fff" stroke-width="3"/><circle cx="240" cy="111" r="6" fill="#fff"/>
</svg></body></html>`

export async function capture(h) {
  const { browser, newPage, go, settle, shot, blur, DESKTOP, DESKTOP_HIDPI, OUT } = h
  const det = DETACHMENTS.harborview.id
  const today = todayPHT()
  const range = cutoffOf(today)
  const story = storyFor(today)
  const cellDay = story.cellListDay
  const t2s = ASSIGNMENT_IDS['DS:T2S']
  const out = OUT.inspections

  async function adminPage(format) {
    const page = await newPage(browser, GUIDE_ADMIN.email, format)
    // The drawer's map iframe: answered locally (see the header).
    await page.route(/openstreetmap\.org/, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: MAP_HTML }))
    return page
  }
  const compliance = `${BASE_PATH}?det=${det}`
  const matrixOf = (page) => page.locator('div:has(> div > table)').filter({ has: page.getByRole('columnheader', { name: 'Area' }) }).first()

  // ── Compliance: overview (desktop viewport) ─────────────────────────────────
  let page = await adminPage(DESKTOP)
  await go(page, compliance)
  await page.getByText('Overall compliance').waitFor()
  await page.getByRole('heading', { name: 'Supervisor scorecards' }).waitFor()
  await blur(page)
  await shot(page, out, 'compliance-overview')
  await page.context().close()

  // ── Compliance: matrix + scorecards clips (hi-dpi) ──────────────────────────
  page = await adminPage(DESKTOP_HIDPI)
  await go(page, compliance)
  await page.getByRole('heading', { name: 'Supervisor scorecards' }).waitFor()
  const table = page.getByRole('table').first()
  const matrixBox = page.locator('div').filter({ has: table }).filter({ hasText: 'shift not started' }).last()
  await blur(page)
  await shot(page, out, 'compliance-matrix', { element: matrixBox })
  await shot(page, out, 'compliance-scorecards', { element: page.locator('section[aria-label="Supervisor scorecards"]') })

  // ── Drawer: one filing ──────────────────────────────────────────────────────
  await page.setViewportSize({ width: 1600, height: 1850 })
  await go(page, `${compliance}&submission=${story.showcaseSubmissionId}`)
  const dialog = page.getByRole('dialog')
  await dialog.getByText('Equipment turnover').waitFor()
  await dialog.getByRole('button', { name: 'Amend…' }).waitFor()
  await page.locator('iframe[title="Location map"]').waitFor()
  await settle(page, 600)
  // The drawer is a full-height sheet: shrink the viewport to its content (ending at the map) so the figure has
  // no blank strip below the map.
  const contentHeight = await dialog.evaluate((el) => {
    const top = el.getBoundingClientRect().top
    let bottom = 0
    for (const c of el.querySelectorAll('*')) {
      const r = c.getBoundingClientRect()
      if (r.height > 0) bottom = Math.max(bottom, r.bottom)
    }
    return Math.ceil(bottom - top)
  })
  await page.setViewportSize({ width: 1600, height: Math.min(1850, contentHeight + 16) })
  await settle(page, 400)
  await blur(page)
  await shot(page, out, 'drawer-submission', { element: dialog })
  await page.setViewportSize({ width: 1600, height: 1000 })

  // ── Drawer: a cell's filings, two ticked ────────────────────────────────────
  await go(page, compliance)
  await page.getByRole('button', { name: new RegExp(`^T2S ${cellDay} ·`) }).click()
  await page.getByText('Submissions for this cell').waitFor()
  await page.getByRole('checkbox', { name: 'Select submission' }).nth(2).waitFor()
  await page.setViewportSize({ width: 1600, height: 880 })
  await settle(page, 400)
  const boxes = page.getByRole('checkbox', { name: 'Select submission' })
  await boxes.nth(2).check()
  await boxes.nth(4).check()
  await page.getByRole('button', { name: 'Clear' }).waitFor()
  await blur(page)
  await shot(page, out, 'drawer-cell-list', { element: page.getByRole('dialog') })
  await page.setViewportSize({ width: 1600, height: 1000 })

  // ── Export menu: top right of the Compliance tab ────────────────────────────
  await go(page, compliance)
  await page.getByRole('button', { name: /^(…|\.\.\.|More|Export)/ }).last().click().catch(async () => { await page.locator('button[aria-haspopup="menu"]').last().click() })
  await page.getByText('Internal Ops Record (PDF)').waitFor()
  await blur(page)
  await shot(page, out, 'export-menu', { clip: { x: 800, y: 40, width: 800, height: 560 } })

  // ── Sample PDFs: the app's own exports for the cut-off ──────────────────────
  for (const [variant, file] of [['client', 'sample-client-report.pdf'], ['internal', 'sample-internal-ops-record.pdf']]) {
    const res = await page.request.get(`${h.BASE}${BASE_PATH}/compliance/export-pdf?detachment=${det}&from=${range.start}&to=${range.end}&variant=${variant}`)
    if (!res.ok()) throw new Error(`[guides] inspections-admin: ${variant} PDF export failed (${res.status()})`)
    const body = await res.body()
    if (body.subarray(0, 4).toString() !== '%PDF') throw new Error(`[guides] inspections-admin: ${variant} export is not a PDF`)
    fs.mkdirSync(out, { recursive: true })
    fs.writeFileSync(path.join(out, file), body)
    console.log(`[guides] wrote public/guides/post-inspections/${file}`)
  }
  await page.context().close()

  // ── Detachments tab and the settings page (desktop) ─────────────────────────
  page = await adminPage(DESKTOP)
  await go(page, `${BASE_PATH}?tab=detachments`)
  await page.getByText('Harborview Exchange').waitFor()
  await page.getByText('Enabled', { exact: true }).waitFor()
  await blur(page)
  await shot(page, out, 'detachments-cards')
  await go(page, `${BASE_PATH}/${det}`)
  await page.getByText('Round time-windows').first().waitFor()
  await settle(page, 600)
  await blur(page)
  await shot(page, out, 'detachment-settings', { fullPage: true })

  // ── Findings: worklist, three ticked, then Mark reviewed (and Undo) ─────────
  await go(page, `${BASE_PATH}?tab=findings&det=${det}`)
  await page.getByRole('button', { name: 'Re-scan findings' }).waitFor()
  await page.getByRole('checkbox', { name: /^Select finding/ }).first().waitFor()
  await blur(page)
  await shot(page, out, 'findings-worklist')
  const rows = page.getByRole('checkbox', { name: /^Select finding/ })
  for (const i of [0, 1, 2]) await rows.nth(i).check()
  await page.getByRole('button', { name: 'Mark reviewed' }).waitFor()
  await blur(page)
  await shot(page, out, 'findings-bulk-bar')
  await page.getByRole('button', { name: 'Mark reviewed' }).click()
  const toast = page.getByText(/^Applied 3/)
  await toast.waitFor()
  await settle(page, 500)
  await shot(page, out, 'findings-undo-toast')
  // Put the three findings back to open: the figures and PDFs all come from the one seed.
  await page.getByRole('button', { name: 'Undo' }).click()
  await page.getByText(/^Restored 3/).waitFor()
  await settle(page, 600)
  await page.context().close()
  void addDays
}
