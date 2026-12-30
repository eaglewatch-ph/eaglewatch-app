// scripts/guides/lib-guide-capture.mjs
//
// Shared Playwright plumbing for the guide figure captures: a signed-in phone
// or desktop page for a guide-world user, a screenshot writer, and the
// scrolling helpers every figure uses. Local stack only (lib-guide-auth.mjs
// refuses anything else).
//
// Formats, matching the figures already in the guides:
//   phone   — 390x844 CSS px at deviceScaleFactor 2 → 780x1688 PNGs
//             (supervisors-portal/*, and post-inspections/portal-*.png)
//   desktop — 1600x1000 CSS px at deviceScaleFactor 1 for whole-page figures;
//             element figures (drawers, the matrix, a menu) are clipped from a
//             deviceScaleFactor 2 page so their text stays legible when the
//             guide scales them down.

import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { storageStateFor } from './lib-guide-auth.mjs'

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const BASE = process.env.GUIDES_BASE_URL ?? 'http://localhost:4000'
export const OUT = {
  portal: path.join(ROOT, 'public', 'guides', 'supervisors-portal'),
  inspections: path.join(ROOT, 'public', 'guides', 'post-inspections'),
}

export const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 }
export const DESKTOP = { viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 }
export const DESKTOP_HIDPI = { viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 }

// Chrome that is never part of a figure: the Next.js dev-build indicator (when
// someone captures against `next dev`) and the PWA install prompt.
const HIDE_CSS = `
  nextjs-portal { display: none !important; }
  [data-pwa-install-prompt] { display: none !important; }
`

export async function launch() {
  return chromium.launch()
}

const stateCache = new Map()

/**
 * A fresh signed-in page for `email` in the given format. Each call gets its
 * own context, so localStorage choices (a guide's language, a table/cards
 * toggle) never leak from one figure to the next.
 */
export async function newPage(browser, email, format = PHONE, { localStorage = {} } = {}) {
  if (!stateCache.has(email)) stateCache.set(email, await storageStateFor(email))
  const ctx = await browser.newContext({
    ...format,
    storageState: stateCache.get(email),
    locale: 'en-PH',
    timezoneId: 'Asia/Manila',
    colorScheme: 'light',
  })
  await ctx.addInitScript(([css, seed]) => {
    try { for (const [k, v] of Object.entries(seed)) window.localStorage.setItem(k, v) } catch { /* storage denied: defaults apply */ }
    const add = () => {
      const s = document.createElement('style')
      s.textContent = css
      document.head.appendChild(s)
    }
    if (document.head) add()
    else document.addEventListener('DOMContentLoaded', add, { once: true })
  }, [HIDE_CSS, localStorage])
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.warn(`[guides] page error on ${page.url()}: ${e.name}`))
  return page
}

/**
 * Navigate and wait until the page is quiet (network idle + fonts + images). The idle wait is capped: a supervisor's
 * offline guide check answers 403 and leaves its body unread, so Playwright counts that request as open for good.
 */
export async function go(page, url) {
  await page.goto(BASE + url, { waitUntil: 'load', timeout: 60_000 })
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {})
  await settle(page)
}

export async function settle(page, ms = 300) {
  await page.evaluate(async () => {
    await document.fonts?.ready
    await Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((res) => {
      i.addEventListener('load', res, { once: true }); i.addEventListener('error', res, { once: true })
    })))
  })
  await page.waitForTimeout(ms)
}

/**
 * Write `<dir>/<name>.png`. `clip` / `element` / `fullPage` pass through to
 * Playwright; with none of them the viewport is captured.
 */
export async function shot(page, dir, name, { element, ...opts } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${name}.png`)
  if (element) await element.screenshot({ path: file, ...opts })
  else await page.screenshot({ path: file, ...opts })
  console.log(`[guides] wrote ${path.relative(ROOT, file)}`)
  return file
}

/**
 * Scroll so that `el` sits just under the fixed app header (rather than
 * wherever scrollIntoViewIfNeeded leaves it — the portal's dark scope panel is
 * ~640px tall and otherwise eats most of an 844px figure).
 */
export async function scrollUnderHeader(page, el, offset = 110) {
  await el.evaluate((e) => e.scrollIntoView({ block: 'start' }))
  await page.evaluate((o) => window.scrollBy(0, -o), offset)
  await page.waitForTimeout(250)
}

/** Drop focus so no field shows a focus ring or a selected-text highlight. */
export async function blur(page) {
  await page.evaluate(() => document.activeElement?.blur?.())
  await page.waitForTimeout(150)
}
