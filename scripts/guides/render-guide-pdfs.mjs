// scripts/guides/render-guide-pdfs.mjs
//
// Regenerates the dated PDF snapshots in docs/guides/ from the in-app guides.
// The in-app tab is always the master; these are the paper face of the same
// DOM, produced through `GuidePrintStyles`' @media print rules.
//
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   node e2e/fixtures/seed-db.mjs
//   npm run dev &                      # port 4000, NOT 3000
//   node scripts/guides/render-guide-pdfs.mjs                 # all of them
//   node scripts/guides/render-guide-pdfs.mjs portal-en       # just one
//
// Notes that cost time the first time round:
//   * `page.pdf()` is Chromium-only and does NOT apply @media print unless the
//     emulation is set — hence emulateMedia below.
//   * Figures are `loading="lazy"`; a PDF of a page nobody scrolled renders
//     them blank. Every <img> is forced eager and awaited before the render.
//   * The supervisors-portal guide's language is React state persisted in
//     localStorage, not a URL param, so the language is selected by SEEDING
//     that key before the page loads (addInitScript) — a click after load
//     works too but races the hydration that reads the stored value.
//   * The seeded e2e admin has roles ['super_admin','admin'], which satisfies
//     both requireAdminSection(...) and requireSupervisorOrAdminPage().

import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { storageStateFor } from './lib-guide-auth.mjs'
import { todayPHT } from './guide-world.mjs'

const BASE = process.env.GUIDES_BASE_URL ?? 'http://localhost:4000'
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const OUT = path.join(ROOT, 'docs', 'guides')

// The date stamped into the filenames. Keep it in step with the "Last updated"
// line each guide renders — the filename is what tells a reader how old the
// paper copy in their hand is.
const DATE = process.env.GUIDES_DATE ?? todayPHT()

const GUIDES = [
  {
    key: 'post-inspections',
    url: '/dashboard/admin/reports/post-inspections?tab=guide',
    file: (d) => `${d}-post-inspections-admin-guide.pdf`,
    ready: 'Post Inspections — Admin Guide',
  },
  {
    key: 'post-proposals',
    url: '/dashboard/admin/clients/idof/post-proposals?tab=guide',
    file: (d) => `${d}-post-proposals-admin-guide.pdf`,
    ready: 'Post Proposals — Admin Guide',
  },
  {
    key: 'portal-en',
    url: '/dashboard/supervisors-portal/guide',
    file: (d) => `${d}-supervisors-portal-guide-en.pdf`,
    lang: 'en',
    ready: 'Supervisors Portal — Guide',
  },
  {
    key: 'portal-tl',
    url: '/dashboard/supervisors-portal/guide',
    file: (d) => `${d}-supervisors-portal-guide-tl.pdf`,
    lang: 'tl',
    ready: 'Gabay sa Supervisors Portal',
  },
]

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const todo = only.length ? GUIDES.filter((g) => only.includes(g.key)) : GUIDES
if (todo.length === 0) throw new Error(`[guides] no guide matches ${only.join(', ')} — keys: ${GUIDES.map((g) => g.key).join(', ')}`)

const email = process.env.E2E_TEST_ADMIN_EMAIL
if (!email) throw new Error('[guides] E2E_TEST_ADMIN_EMAIL unset — source e2e/fixtures/test-env.sh')

fs.mkdirSync(OUT, { recursive: true })
const state = await storageStateFor(email)
const browser = await chromium.launch()

for (const g of todo) {
  // A fresh context per guide: the language seed is per-origin localStorage,
  // and reusing one context would leak the previous guide's choice.
  const ctx = await browser.newContext({ storageState: state })
  if (g.lang) {
    await ctx.addInitScript(([key, value]) => {
      try { window.localStorage.setItem(key, value) } catch { /* storage denied — the guide falls back to its default */ }
    }, ['portal-guide-lang', g.lang])
  }
  const page = await ctx.newPage()
  await page.goto(BASE + g.url, { waitUntil: 'networkidle' })
  await page.getByText(g.ready, { exact: false }).first().waitFor()

  // Force every figure to load and finish before rendering — `loading="lazy"`
  // images below the fold are otherwise blank in the PDF.
  await page.evaluate(async () => {
    const imgs = [...document.images]
    for (const img of imgs) img.loading = 'eager'
    await Promise.all(imgs.map((img) => (img.complete && img.naturalWidth > 0
      ? Promise.resolve()
      : new Promise((res) => { img.addEventListener('load', res, { once: true }); img.addEventListener('error', res, { once: true }) }))))
  })
  const broken = await page.evaluate(() => [...document.images].filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.src))
  if (broken.length) throw new Error(`[guides] ${g.key}: ${broken.length} figure(s) failed to load: ${broken.slice(0, 3).join(', ')}`)

  await page.emulateMedia({ media: 'print' })
  const file = path.join(OUT, g.file(DATE))
  await page.pdf({ path: file, format: 'A4', printBackground: true })
  const kb = Math.round(fs.statSync(file).size / 1024)
  console.log(`[guides] ${g.key} → ${path.relative(ROOT, file)} (${kb} KB)`)
  await ctx.close()
}

await browser.close()
