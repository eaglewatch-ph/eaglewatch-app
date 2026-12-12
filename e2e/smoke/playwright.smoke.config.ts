// Separate config so the pipeline's smoke run (scripts/verify.mjs `e2e` step) uses its own port and server and never
// collides with a developer's dev server or the nightly suite (playwright.config.ts, which ignores this folder).
//
// It lives under e2e/ rather than at the repo root on purpose: checks.yml triggers on root `*.ts` files, and
// check-expected-checks.mjs (Direction 7) wants every such file listed in scripts/lib/expected-checks.mjs; under e2e/** the
// existing `e2e/**` path already covers it. Run it from the repo root:
//   npx playwright test -c e2e/smoke/playwright.smoke.config.ts --project=smoke
import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'
import { browserLaunchOptions } from '../../scripts/lib/browser-env'

const ROOT = path.resolve(__dirname, '..', '..')

// verify's supabase-local env step exports PIPELINE_SMOKE_PORT (4310..4809, from a hash of the project name), so two
// projects verifying at once never share a port; 4310 is only the standalone fallback.
const PORT = Number(process.env.PIPELINE_SMOKE_PORT || 4310)

export default defineConfig({
  testDir: __dirname,
  outputDir: path.join(ROOT, '.verify', 'playwright-results'),
  timeout: 60_000,
  retries: 0,
  workers: 1,
  // dup-summary: fails the run for a smoke test that did not go through e2e/fixtures/test.ts (the dup-window probe).
  reporter: [['list'], [path.join(ROOT, 'e2e', 'reporters', 'dup-summary.ts')]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: 'retain-on-failure', launchOptions: browserLaunchOptions() },
  projects: [{ name: 'smoke', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // Serves the production build that verify's `build` step just made (`next start` needs `.next/`).
    command: `npx next start -p ${PORT}`,
    cwd: ROOT,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
})
