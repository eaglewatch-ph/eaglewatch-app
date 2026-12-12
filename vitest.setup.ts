// Armed first: component tests must not reach the network either (see vitest.no-network.ts).
import './vitest.no-network'
import '@testing-library/jest-dom'
import { cleanup, configure } from '@testing-library/react'
import { afterAll, afterEach, expect, vi } from 'vitest'

// Tripwire: the dom project runs on vmForks (vitest.config.ts), which gives each test FILE its own jsdom window only while Vitest
// hands files to workers one by one (maxWorkers >= 2). With a single worker it batches every file into one task, so they all share
// one window and silently leak DOM, localStorage and globals into each other. This setup file runs once per file: the second file to
// reach the same window fails loudly instead of passing or failing for the wrong reason.
const DOM_PAGE_OWNER = Symbol.for('eaglewatch.vitest.domPageOwner')
const domPage = globalThis as unknown as Record<symbol, string | undefined>
const thisFile = expect.getState().testPath ?? 'unknown test file'
const firstFile = domPage[DOM_PAGE_OWNER]
if (firstFile !== undefined && firstFile !== thisFile) {
  throw new Error(
    `[dom-isolation] ${thisFile} is running in the jsdom window that already ran ${firstFile}: dom test files are sharing one page because ` +
      'vmForks ran with a single worker (--maxWorkers=1, --no-file-parallelism, or one CPU). Keep the files isolated with EW_VITEST_WORKERS=1 or ' +
      '--pool=forks, or run with 2 or more workers (--maxWorkers=100% on a 2-core machine; a command-line flag beats EW_VITEST_WORKERS).',
  )
}
domPage[DOM_PAGE_OWNER] = thisFile

// `process` is the worker's real one under vmForks, so a process.env write (a bare assignment or vi.stubEnv, whose own restore map is
// per file) outlives the file and leaks into the next file of that worker (Sidebar.test.tsx left ARRIVAL_SOUNDOFF_ENABLED set,
// upload-missing-user-id.test.tsx the public Supabase settings). Put the environment back after every file instead of fixing each leaker.
// This setup file's afterAll is registered first, so it runs after the test file's own afterAll hooks.
//
// A file that FAILS DURING COLLECTION (a syntax error or a throwing import after it set process.env at module scope) never reaches its
// afterAll, so its leak would become the next file's baseline and stay for the rest of the worker. The state therefore lives on
// `process` (shared by the worker's files): a file that finds the previous one unrestored first reverts the keys that file changed
// relative to ITS own snapshot, skipping the keys Vitest itself rewrites for every file before setup runs (VITEST_*, SSR, DEV, PROD, MODE).
const ENV_STATE = Symbol.for('eaglewatch.vitest.envState')
const worker = process as unknown as Record<symbol, { before: NodeJS.ProcessEnv; restored: boolean } | undefined>
const VITEST_OWNED_ENV = /^(VITEST|SSR$|DEV$|PROD$|MODE$|BASE_URL$)/
const previousFile = worker[ENV_STATE]
if (previousFile && !previousFile.restored) {
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(previousFile.before)])) {
    if (VITEST_OWNED_ENV.test(key) || process.env[key] === previousFile.before[key]) continue
    if (previousFile.before[key] === undefined) delete process.env[key]
    else process.env[key] = previousFile.before[key]
  }
}
const envState = { before: { ...process.env }, restored: false }
worker[ENV_STATE] = envState
afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in envState.before)) delete process.env[key]
  Object.assign(process.env, envState.before)
  envState.restored = true
})

// Testing Library's waitFor / findBy give up after 1s by default. Under a busy
// machine a jsdom render + effects pass routinely takes longer than that, so a
// deterministic "wait until it settles" assertion fails with the element still
// about to appear (toBeEnabled / "Unable to find an accessible element" in the
// 2026-10-07 full run, across AwardsWorklistClient, UirApprovalClient and
// ManagedCombobox). Five test files already set this per file; it is global now.
// It only lengthens how long a wait may poll BEFORE failing — a wait that is
// satisfied returns at once, so green runs are no slower. (No test asserts that
// a waitFor throws.) Must stay below testTimeout in vitest.config.ts.
configure({ asyncUtilTimeout: 5000 })

// ScrollHintRow (and other overflow-aware components) use ResizeObserver,
// which jsdom does not implement.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
}

// Radix FocusScope (every Dialog / AlertDialog / Popover) schedules `setTimeout(() => container.dispatchEvent(new
// CustomEvent(...)), 0)` when it unmounts. If that timer is still pending when Vitest tears the jsdom environment
// down (the last test of a file unmounts in cleanup, and teardown can win the 1ms race on a busy machine) the global
// `CustomEvent` is Node's native class again and jsdom throws "parameter 1 is not of type 'Event'" as an unhandled
// error that fails the whole run although every test passed (CI: SubmissionDrawer-refresh,
// RenewalSubmitDialog-photo-failure; reproduced by __tests__/vitest-setup-radix-teardown.test.tsx). So after every
// test: unmount, then yield one real macrotask. Timers with the same delay fire in creation order, so ours runs after
// any zero-delay timer the unmount queued: deterministic, not a guess at "long enough". This hook is registered before
// the test files' own afterEach hooks, so it runs after them. Skipped while a test has left fake timers on (the clock
// is frozen, so Radix's timer can never fire into the teardown).
const realSetTimeout = globalThis.setTimeout
afterEach(async () => {
  cleanup()
  if (vi.isFakeTimers()) return
  await new Promise<void>((resolve) => realSetTimeout(resolve, 0))
})
