// scripts/guides/capture-post-setup-figures.mjs
//
// Captures the four phone-format figures for the supervisor guide's
// "Setting up your posts" section, against the LOCAL stack and the fabricated
// Northgate Plaza site from seed-post-setup-capture.mjs.
//
//   set -a; . e2e/fixtures/test-env.sh; set +a
//   node e2e/fixtures/seed-db.mjs
//   node scripts/guides/seed-post-setup-capture.mjs
//   npm run dev &                       # port 4000, NOT 3000
//   node scripts/guides/capture-post-setup-figures.mjs
//
// 390x844 at deviceScaleFactor 2 — i.e. the 780x1688 the other 26 figures in
// public/guides/supervisors-portal/ were captured at, so the new section does
// not change format halfway through the guide.
//
// The run PERSISTS NOTHING. It drives the editor from an empty draft through
// Seed from IDOF and one over-authorization edit entirely in client state, and
// never presses Save draft or Submit — the fixture site ends the run with zero
// posts and zero proposals, exactly as it started.

import { chromium } from 'playwright'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { storageStateFor } from './lib-guide-auth.mjs'

const DET = 'c01de700-0000-4000-8000-00000000c001'
const BASE = process.env.GUIDES_BASE_URL ?? 'http://localhost:4000'
const PORTAL = '/dashboard/supervisors-portal/daily-reports'
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'guides', 'supervisors-portal')

const email = process.env.E2E_TEST_SUPERVISOR_EMAIL
if (!email) throw new Error('[guides] E2E_TEST_SUPERVISOR_EMAIL unset — source e2e/fixtures/test-env.sh')

const state = await storageStateFor(email)
const browser = await chromium.launch()
const ctx = await browser.newContext({
  storageState: state,
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
})
const page = await ctx.newPage()

async function shot(name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) })
  console.log(`[guides] wrote ${name}.png`)
}

// Scroll so that `el` sits just under the fixed app header, rather than
// wherever scrollIntoViewIfNeeded happens to leave it — the portal's dark scope
// panel is ~640px tall and otherwise eats most of a 844px figure.
async function scrollUnderHeader(el) {
  await el.evaluate((e) => e.scrollIntoView({ block: 'start' }))
  await page.evaluate(() => window.scrollBy(0, -110))
  await page.waitForTimeout(250)
}

// ── 1. The entry card on Daily Reports ─────────────────────────────────────
await page.goto(`${BASE}${PORTAL}?det=${DET}`, { waitUntil: 'networkidle' })
await page.getByText('No posts yet — set them up').waitFor()
await scrollUnderHeader(page.getByRole('heading', { name: 'Daily Reports' }))
await shot('post-setup-card')

// ── 2. The Seed from IDOF dialog ───────────────────────────────────────────
await page.goto(`${BASE}${PORTAL}/post-setup?det=${DET}`, { waitUntil: 'networkidle' })
await page.getByRole('button', { name: 'Seed from IDOF' }).click()
// 6 day-shift (Mon-Sat; Sunday authorizes 5) + 4 night-shift, per the fixture.
await page.getByText('Will generate 6 day-shift + 4 night-shift posts.').waitFor()
// Radix autofocuses the first field and selects its text; left as-is the figure
// shows a highlighted DS that reads as an edit in progress.
await page.evaluate(() => (document.activeElement)?.blur?.())
await page.waitForTimeout(200)
await shot('post-setup-seed')

// ── 3. One row open, showing the fields ────────────────────────────────────
await page.getByRole('button', { name: 'Generate 10 posts' }).click()
const ds1 = page.getByRole('button', { name: /^DS-1\b/ }).first()
await ds1.waitFor()
await ds1.click()
await page.waitForTimeout(250)
await scrollUnderHeader(ds1)
await shot('post-setup-rows')

// ── 4. The counter, pushed over the Sunday authorization ───────────────────
// DS-6 is seeded active Mon-Sat only — Sunday authorizes five day-shift posts,
// the other six days authorize six. Setting DS-6 to Daily adds the Sunday the
// IDOF does not authorize, which is the smallest real edit that produces
// exactly one red line — the case the surrounding copy describes.
await ds1.click()
await page.getByRole('button', { name: /^DS-6\b/ }).first().click()
await page.getByRole('button', { name: /^Mon–Sat/ }).click()
await page.getByRole('button', { name: 'Daily', exact: true }).click()
await page.keyboard.press('Escape')
await page.getByText('Sun DS: 6 permanent posts vs 5 authorized', { exact: false }).waitFor()
// Collapse DS-6 again: the figure is about the counter, and an open row pushes
// it a full screen out of frame.
await page.getByRole('button', { name: /^DS-6\b/ }).first().click()
await page.waitForTimeout(250)
await scrollUnderHeader(page.getByRole('heading', { name: /^Set up posts/ }))
await shot('post-setup-counter')

await browser.close()
console.log('[guides] done — 4 figures in public/guides/supervisors-portal/')
