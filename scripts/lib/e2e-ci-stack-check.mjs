// Pure decisions for the local "is the shared e2e-ci stack behind main?" warning that
// e2e/fixtures/global-setup.ts prints (it runs `scripts/e2e-ci-catch-up.mjs --check`).
// No process, fs or network access here, so scripts/__tests__/e2e-ci-stack-check.test.ts covers it.

import { CATCH_UP_COMMAND } from './e2e-ci-catch-up.mjs'

export const E2E_CI_API_PORT = '55321'
export const CHECK_TIMEOUT_MS = 20_000

// CATCH_UP_COMMAND runs from ANY checkout; it applies only if the stack is behind main and refuses while anyone uses it.
// The check script's "<n> migration(s) behind main — run: <cmd>" becomes advice for AFTER the test run (the apply
// refuses while a playwright run is active, including this one). A line without that hint (e.g. only "this branch has
// migrations the stack lacks") is shown as the script wrote it.
const BEHIND_HINT_RE = /^(.*? behind main) — run: npm run db:e2e-ci:catch-up(?: -- --if-behind)?(.*)$/
function behindWarning(firstLine) {
  const m = BEHIND_HINT_RE.exec(firstLine || 'e2e-ci is behind main — run: npm run db:e2e-ci:catch-up')
  if (!m) return firstLine
  return `${m[1]} — after this run, bring it up to date with: ${CATCH_UP_COMMAND} (it refuses while anyone uses the stack)${m[2]}`
}

// Check only on a developer machine (not CI), only when the run targets the shared
// e2e-ci stack (API port 55321), and only when not opted out with E2E_SKIP_STACK_CHECK.
export function shouldCheckE2eCiStack({ env, supabaseUrl }) {
  if (env?.CI) return false
  if (env?.E2E_SKIP_STACK_CHECK) return false
  try {
    return new URL(String(supabaseUrl)).port === E2E_CI_API_PORT
  } catch {
    return false
  }
}

// result: the spawnSync result of the --check run. Returns the console line to print
// ({ level: 'warn' | 'info', text }) or null for "up to date, say nothing".
export function describeCheckOutcome(result) {
  const firstLine = String(result?.stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean)
  if (result?.error) {
    const timedOut = result.error.code === 'ETIMEDOUT'
    const why = timedOut ? `timed out after ${CHECK_TIMEOUT_MS / 1000}s` : String(result.error.message ?? result.error)
    return { level: 'info', text: `[e2e] could not check e2e-ci freshness: ${why}` }
  }
  if (result?.status === 0) return null
  if (result?.status === 10) return { level: 'warn', text: `[e2e] WARNING: ${behindWarning(firstLine)}` }
  const why =
    result?.status === 2 && firstLine
      ? firstLine
      : result?.status == null
        ? `check was killed${result?.signal ? ` (${result.signal})` : ''}`
        : `check exited ${result.status}${firstLine ? `: ${firstLine}` : ''}`
  return { level: 'info', text: `[e2e] could not check e2e-ci freshness: ${why}` }
}
