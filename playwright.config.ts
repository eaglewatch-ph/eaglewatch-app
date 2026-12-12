import { defineConfig, devices } from '@playwright/test'
import { browserLaunchOptions } from './scripts/lib/browser-env'

// Playwright config for the Eaglewatch E2E suite.
//
// Dev server runs on port 4000 (see `npm run dev`) — not 3000. The suite
// auto-starts the server via `webServer` and reuses an already-running
// instance locally. CI gets clean cold starts + retries.
//
// Storage state: `e2e/.auth/admin.json` is generated on first run by the
// global-setup script (TBD) and reused per-project so each test starts
// already authenticated as the test admin user.

export default defineConfig({
  testDir: './e2e',
  // The pipeline smoke (e2e/smoke) has its own config + server (e2e/smoke/playwright.smoke.config.ts, run by scripts/verify.mjs);
  // the nightly suite does not pick it up.
  testIgnore: /\/e2e\/smoke\//,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // 120s (vs the 30s default) absorbs Turbopack's first-hit route compile in
  // CI. `npm run dev` compiles each route on its FIRST navigation with no warm
  // cache, and with workers:1 whichever test reaches a route first pays the
  // full compile — which has been observed to exceed 60s under load (a moving
  // flaky-timeout target: roster, guard-request detail, /429, …). 120s gives
  // every first navigation headroom; the heaviest routes also retry via
  // e2e/fixtures/nav.ts:gotoResilient, and retries:2 covers the rare tail.
  timeout: 120_000,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  // dup-summary: the dup-window probe's job-summary line + the check that every test ran under e2e/fixtures/test.ts.
  // The console reporter first: dup-summary's printsToStdio() is true, so Playwright adds no default one, and without it
  // the log has no `N flaky` / `N failed` tail for scripts/lib/playwright-flaky.mjs (the merge gate's flaky warning).
  reporter: [[process.env.CI ? 'dot' : 'list'], ['html'], ['./e2e/reporters/dup-summary.ts']],
  globalSetup: require.resolve('./e2e/fixtures/global-setup'),
  use: {
    baseURL: 'http://localhost:4000',
    headless: true,
    // No DISPLAY for a headless browser (WSLg's X server stalls its compositor); headed/debug/UI runs keep it — see scripts/lib/browser-env.ts.
    launchOptions: browserLaunchOptions(),
    storageState: 'e2e/.auth/admin.json',
    // A red nightly used to leave almost nothing behind. `error-context.md` is
    // written per failure, but it carries only the error + test source, and for
    // some failures not even a page snapshot — diagnosing the 2026-09-07..09
    // reds meant re-reading three full CI logs because there was no artefact
    // showing what the page was actually doing. CI uploads playwright-report/
    // for 7 days.
    //
    // `on-first-retry` only ever records the retry, which PASSES for a flake,
    // so a flake leaves no recording of the attempt that broke (the 2026-10-07
    // production-build flakes: a form found twice, one copy still in React's
    // hidden streaming container). E2E_TRACE_ALL=1 — a manual e2e.yml run with
    // "Record every attempt" ticked — switches to
    // `retain-on-failure-and-retries`: every attempt is recorded and a passing
    // attempt's trace is deleted. It is opt-in because recording every attempt
    // roughly doubles the suite on CI (4.8 → 8.3 min, run 37735140202, with or
    // without the screencast).
    trace: process.env.E2E_TRACE_ALL === '1' ? 'retain-on-failure-and-retries' : 'on-first-retry',
  },
  webServer: {
    // E2E_SERVER=start (set by .github/workflows/e2e.yml after `npm run build`)
    // serves the production build instead of next dev — see the build step's
    // note there for why. Everything else (local runs, the WebKit tap-target
    // workflows) keeps next dev.
    command: process.env.E2E_SERVER === 'start' ? 'npm run start -- -p 4000' : 'npm run dev',
    url: 'http://localhost:4000',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      // The tap-target suite is WebKit-only by design (see its own header —
      // Chromium reports every <select> as 44px and would make the whole thing
      // pass vacuously). Excluded here so it does not also run under Chromium.
      testIgnore: [/tap-targets\//, /\/e2e\/smoke\//],
    },
    {
      // Measured, not asserted-in-source: renders the phone-first routes in
      // WebKit at iPhone-13 metrics and fails on any control under 44px or any
      // field under 16px. This is the ONLY check that sees through a shared
      // component — `npm run lint:tap` reads class strings per file, so a page
      // that renders <SearchableSelect> looks clean whatever size it ships.
      // Run by .github/workflows/tap-target-smoke.yml (advisory, not a gate).
      name: 'webkit-phone',
      testMatch: /tap-targets\/.*\.spec\.ts/,
      use: { ...devices['iPhone 13'] },
    },
  ],
})
