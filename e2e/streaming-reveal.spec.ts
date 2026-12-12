// e2e/streaming-reveal.spec.ts
//
// Deterministic repro for #1452 (the "element resolved to 2 elements" streaming duplicate).
//
// React 19.3's streaming runtime does not reveal a streamed Suspense boundary at once: `$RC(boundary, segment)` marks the
// boundary `<!--$~-->`, queues it on `$RB` and lets `$RV` (the only code that removes the parked `<div hidden id="S:N">`)
// run from requestAnimationFrame / a <= 300 ms timer (react-dom-server.*.js, completeBoundaryScriptFunctionOnly). If a
// context or props update reaches the still-dehydrated boundary inside that window, React client-renders it and every id
// in the section exists twice until `$RV` runs. On a fast machine the window is a few hundred ms; on a CI runner it
// is wide enough to flake. This spec widens it to at least 3 s on EVERY run by deferring `$RV`, so the duplicate shows up
// on every page where something fires, whatever the runner's speed. The reveal is held until DEFER_MS after the context
// probe's first React commit while a segment was parked (so provider updates that follow hydration still land in the
// window; capped at HOLD_MAX_MS), and the spec then asserts that commit happened and that the cap did not cut the window
// short: a page whose hydration landed only after the reveal would otherwise pass without overlapping an update with a
// parked boundary.
//
// How `$RV` is deferred: the inline streaming script assigns the global (`$RB=[];$RV=function(a){...};$RC=function(a,b){...}`)
// and `$RC` reads `$RV` at call time (`$RV.bind(null,$RB)`, from a timer). So an accessor on `window.$RV` that returns a
// wrapper of whatever the page assigned makes every later `$RC` schedule the deferred version.
//
// This is the regression guard for #1452, part of the normal e2e suite. A dup window fails the attempt (the fixture's
// `dupProbeFail` defaults to true), and the deferred $RV widens the window to ~3 s, so any shell provider mounted in a
// dashboard layout whose context value changes during load fails here, on every run, whatever the runner's speed. The
// failure message lists the context probe's records (ctx-change = the provider whose value changed, boundary-reveal =
// the boundary that was client-rendered while parked and who re-rendered above it, history / rsc-fetch = router actions),
// which name the culprit. Root cause and fix: NavGroupMemory, PortalBadgeProvider and UnreadNotificationsProvider changed
// their value after mount; they now publish a stable store (lib/ui/value-store.ts, read via useSyncExternalStore).
//
// Run it alone (local stack + :4000 server): `npx playwright test --project=chromium e2e/streaming-reveal.spec.ts`
// (or `-g @streaming-reveal`). Opt-in extras: E2E_CTX_PROBE=1 (context probe in every spec) and E2E_NO_MINIFY=1 at
// BUILD time (readable component names); see e2e/README.md "Streaming reveal guard".
import { test, expect, type Page } from './fixtures/test'
import { gotoResilient } from './fixtures/nav'
import fs from 'fs'
import path from 'path'

const DEFER_MS = 3000
// The longest the reveal is held waiting for a commit while parked and then DEFER_MS after it; under settleStream's 20 s
// wait, and a miss (no commit, or the cap cut the post-commit window short) fails the spec.
const HOLD_MAX_MS = 10_000

const GUARD_STATE = path.join(__dirname, '.auth', 'guard.json')
const hasGuardFixture = (() => {
  try {
    const s = JSON.parse(fs.readFileSync(GUARD_STATE, 'utf8'))
    return Array.isArray(s.cookies) && s.cookies.length > 0
  } catch {
    return false
  }
})()

test.describe('streaming reveal (#1452)', () => {
  // The context probe names the culprit in the failure message; a dup window fails the attempt by the fixture default.
  test.use({ ctxProbe: true })

  test.beforeEach(async ({ context }) => {
    await context.addInitScript(({ deferMs, holdMaxMs }: { deferMs: number; holdMaxMs: number }) => {
      const w = window as unknown as Record<string, unknown>
      w.__rvDeferred = 0
      // Count of reveals being held on purpose: the stuck-segment scan (e2e/fixtures/dup-probe-init.ts) skips them.
      w.__rvHold = 0
      // Set when a hold ended at holdMaxMs with less than deferMs since the first commit seen while parked (or no commit).
      w.__rvCutShort = false
      let real: ((...a: unknown[]) => unknown) | undefined
      let wrapped: unknown
      Object.defineProperty(window, '$RV', {
        configurable: true,
        get: () => wrapped,
        set: (fn: (...a: unknown[]) => unknown) => {
          real = fn
          wrapped = function (this: unknown, ...args: unknown[]) {
            w.__rvDeferred = (w.__rvDeferred as number) + 1
            w.__rvHold = (w.__rvHold as number) + 1
            const start = performance.now()
            const check = () => {
              const held = performance.now() - start
              const first = w.__firstParkedCommitAt as number | undefined
              const sinceFirst = first === undefined ? -1 : performance.now() - first
              const windowOpen = held >= deferMs && sinceFirst >= deferMs
              if (held < holdMaxMs && !windowOpen) {
                setTimeout(check, 50)
                return
              }
              if (!windowOpen) w.__rvCutShort = true
              try {
                real!.apply(this, args)
              } finally {
                w.__rvHold = (w.__rvHold as number) - 1
              }
            }
            setTimeout(check, deferMs)
          }
        },
      })
    }, { deferMs: DEFER_MS, holdMaxMs: HOLD_MAX_MS })
  })

  // The streamed reveal has to have run (deferred) on the page, AND React has to have committed while a segment was
  // parked, or a pass would prove nothing. The reveal was held for that commit (up to HOLD_MAX_MS), so a miss here means
  // hydration never landed while the segment was parked: fail it rather than pass vacuously.
  const expectDeferredReveal = async (page: Page) => {
    const seen = await page.evaluate(() => {
      const w = window as unknown as { __rvDeferred?: number; __commitsWhileParked?: number; __commitsTotal?: number; __rvCutShort?: boolean }
      return { deferred: w.__rvDeferred ?? 0, commits: w.__commitsWhileParked ?? 0, total: w.__commitsTotal ?? 0, cutShort: w.__rvCutShort === true }
    })
    expect(seen.deferred, 'no streamed boundary was revealed through $RV on this page: the repro did not exercise anything').toBeGreaterThan(0)
    expect(seen.commits, `React committed ${seen.total} time(s) in total but ${seen.commits} while a streamed segment was parked (held up to ${HOLD_MAX_MS} ms): ${seen.total === 0 ? 'hydration never ran' : 'hydration ran before the segment parked and nothing updated while it was parked'}, so a pass would prove nothing`).toBeGreaterThan(0)
    expect(seen.cutShort, `the reveal was released at HOLD_MAX_MS (${HOLD_MAX_MS} ms) less than ${DEFER_MS} ms after the first commit while parked: the window for later provider updates was cut short, so a pass would prove nothing`).toBe(false)
  }

  const ADMIN_PAGES = [
    '/dashboard/admin',
    '/dashboard/admin/settings/uir-stats-targets',
    '/dashboard/reports/securityassistant/uir/stats',
    '/dashboard/admin/clients/detachments',
    '/dashboard/admin/deployment/guard-movement',
  ]
  for (const url of ADMIN_PAGES) {
    test(`admin: ${url} has no duplicate while the reveal is deferred`, { tag: '@streaming-reveal' }, async ({ page }) => {
      // gotoResilient waits for the parked segments to clear, i.e. for the deferred $RV to have run.
      await gotoResilient(page, url)
      await expectDeferredReveal(page)
    })
  }

  test.describe('as the supervisor', () => {
    test.use({ storageState: 'e2e/.auth/supervisor.json' })
    test('supervisor: /dashboard/supervisors-portal/training has no duplicate while the reveal is deferred', { tag: '@streaming-reveal' }, async ({ page }) => {
      await gotoResilient(page, '/dashboard/supervisors-portal/training')
      await expectDeferredReveal(page)
    })
  })

  test.describe('as the guard', () => {
    test.skip(!hasGuardFixture, 'No seeded guard fixture (E2E_TEST_GUARD_EMAIL).')
    test.use({ storageState: GUARD_STATE })
    test('guard: /dashboard/training has no duplicate while the reveal is deferred', { tag: '@streaming-reveal' }, async ({ page }) => {
      await gotoResilient(page, '/dashboard/training')
      // Not every guard page streams a boundary; record that instead of failing when this one does not.
      const deferred = await page.evaluate(() => (window as unknown as { __rvDeferred?: number }).__rvDeferred ?? 0)
      if (deferred === 0) test.info().annotations.push({ type: 'no-streamed-boundary', description: '/dashboard/training did not stream a boundary' })
      else await expectDeferredReveal(page)
    })
  })
})
