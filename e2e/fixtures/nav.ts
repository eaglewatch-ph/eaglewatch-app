// e2e/fixtures/nav.ts
//
// Shared navigation helper for the E2E suite.
//
// `gotoResilient` exists for routes that hit Turbopack's dev cold-start in CI.
// `npm run dev` compiles each route on its FIRST navigation with no warm
// cache, and with `workers: 1` whichever test reaches a route first pays the
// full compile. That first navigation exhibits TWO distinct flakes:
//
//   1. Slowness — the compile can exceed a tight per-test timeout while
//      `page.goto` waits for `load`. (The global timeout is also raised to
//      120s in playwright.config.ts to give every first nav headroom.)
//   2. Connection reset — the dev server occasionally drops the very first
//      request mid-compile, so `page.goto` rejects with net::ERR_CONNECTION_RESET.
//
// Both are transient and clear on a retry (the route is compiled/warming by
// then). gotoResilient navigates with `domcontentloaded` + a bounded
// per-attempt timeout and RETRIES on any error (timeout or connection reset),
// then confirms the page settled. The settle check defaults to the page's <h1>
// (present on every dashboard shell); pass `settle` for routes without one
// (e.g. the standalone /429 page).

import { expect, type Page, type Locator } from './test'

// Under `next start` (E2E_SERVER=start) React's streaming keeps a hidden copy of
// each streamed boundary in `<div hidden id="S:n">` until the stream finishes.
// Until then a strict-mode locator can resolve to 2 elements (the live one plus
// the hidden copy) and throw on its first poll. Wait the stream out before any
// strict locator runs (see the note in playwright.config.ts).
export async function settleStream(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page
          .evaluate(
            () =>
              document.readyState !== 'loading' &&
              !document.querySelector('div[hidden][id^="S:"]'),
          )
          // A redirect (or a client navigation) mid-poll destroys the execution context and rejects the
          // evaluate; that page is not settled yet, so poll again on the new document instead of failing.
          .catch(() => false),
      {
        timeout: 20_000,
        message:
          'React streaming hidden copy (div[hidden][id^="S:"]) never cleared — if this times out it is a Next/React reveal bug: file an issue, do not loosen this wait',
      },
    )
    .toBe(true)
}

export async function gotoResilient(
  page: Page,
  path: string,
  opts: { timeout?: number; attempts?: number; settle?: (page: Page) => Locator } = {},
): Promise<void> {
  const timeout = opts.timeout ?? 60_000
  // 2 attempts (1 retry) clears a single cold-start timeout or connection
  // reset; Playwright's retries:2 re-runs the whole test as a further backstop.
  // Kept at 2 so the heaviest roster tests (3 heavy navs in one test, 150s
  // budget) can't blow their timeout exhausting goto retries.
  const attempts = opts.attempts ?? 2
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto(path, { waitUntil: 'domcontentloaded', timeout })
      const settle = opts.settle
        ? opts.settle(page)
        : page.getByRole('heading', { level: 1 }).first()
      await expect(settle).toBeVisible({ timeout: 20_000 })
      await settleStream(page)
      return
    } catch (e) {
      if (attempt >= attempts - 1) throw e
      // Brief backoff before retrying. net::ERR_CONNECTION_RESET /
      // ERR_CONNECTION_REFUSED mean the dev server briefly stopped accepting
      // connections (Turbopack restarting/compiling under load); an immediate
      // retry can land in the same down-window, so give it a moment to recover.
      await page.waitForTimeout(2_000)
    }
  }
}

/** The employee profile's 201 Files tab with its collapsed "Edit or delete records" list opened (the row-level Edit / Add document / licence sync). */
export async function openDocumentRecords(page: Page, employeeId: string): Promise<void> {
  await gotoResilient(page, `/dashboard/admin/human-resources/employees/${employeeId}?tab=documents`)
  await page.locator('summary').filter({ hasText: 'Edit or delete records' }).click()
  const add = page.getByRole('button', { name: 'Add document', exact: true })
  await expect(add).toBeVisible()
  // <details> opens without React, so the list shows before its buttons work: a click made before hydration is lost.
  await expect.poll(() => add.evaluate((n) => Object.keys(n).some((k) => k.startsWith('__reactProps'))), { timeout: 60_000 }).toBe(true)
}
