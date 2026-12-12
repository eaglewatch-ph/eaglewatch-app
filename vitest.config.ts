import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { forcesSingleWorker, localMaxWorkers } from './scripts/lib/heavy-slots.mjs'

// Two projects, split ONLY by environment. Everything else is identical — see
// `shared` / `sharedTest` below, which both projects spread.
//
// WHY: jsdom is by far the most expensive thing this suite does. Booting a DOM
// per test file cost ~196s of ~230s total work when every file got one, but only
// 57 of 866 files actually touch the DOM. Running the other ~800 under `node`
// cut a 2-worker run from 140s to 49s (~2.9x) when measured. That is the
// difference between the CI gate in .github/workflows/checks.yml finishing
// comfortably and timing out on a 2-core runner, which is exactly what it did
// at first.
//
// WORKERS: on CI this file sets no maxWorkers, so Vitest's default applies:
// max(cpus - 1, 1) for `vitest run`. On the 2-core CI runner that default is ONE
// worker, so checks.yml passes --maxWorkers=100% (2 there) — see the `Run unit
// tests` step. Keep that override in the workflow, not here. LOCALLY (CI unset)
// the cap is about half the cores (localMaxWorkers, EW_VITEST_WORKERS=N
// overrides): the default of cpus - 1 let ONE session's run take the whole Mac
// while other sessions' dev servers, stacks and tests share it. A
// `--maxWorkers` on the command line still wins.
//
// QUEUE: a full local run also waits for room in the machine-wide heavy-check
// queue (scripts/lib/vitest-heavy-slot.mjs, a globalSetup): it reserves
// 1550 MB + 1250 MB per worker (measured 2026-12-03 on the vmForks dom pool: peak RSS 3.5 GB at 2 workers,
// 5.6 GB at 4, x1.15 headroom) against a shared 12 GB / 10-core budget with
// tsc / eslint / next build in other worktrees. It sits at the ROOT, so the two
// projects below share one reservation. Focused runs (a few explicit test
// files), `vitest related`, watch mode and CI skip it. EW_HEAVY_QUEUE=0 turns
// the queue off.
//
// WHICH PROJECT A FILE LANDS IN:
//   *.test.tsx  → dom (jsdom). Component tests are .tsx by convention here.
//   *.test.ts   → node, UNLESS the file opens with the docblock
//
//                   /**
//                    * @vitest-environment jsdom
//                    */
//
//                 which Vitest honours per file and which overrides the
//                 project's environment. Twelve .test.ts files carry it today
//                 (hooks, localStorage/IndexedDB helpers, a canvas density
//                 calc) — grep `@vitest-environment` for the current set.
//
// So if you add a .test.ts that renders a component or touches window /
// document / localStorage, it will fail with `document is not defined` (or
// similar). That is not a broken test — add the docblock above. Do NOT move the
// whole suite back to jsdom to make one file pass.
//
// WATCH THE NODE VERSION when deciding whether a file needs the docblock. Node
// 22+ defines browser-ish globals that 20 did not — `navigator` is the one that
// bit us: submit-with-offline-fallback.test.ts passed under `node` locally on
// Node 24 and failed on CI (then Node 20) with `navigator is not defined`. CI
// now runs Node 24 like prod and dev (.github/workflows/README.md → "Node
// version"), so that split is closed; if you are triaging an environment split,
// check `node -v` against the workflows' `node-version` first.
const shared = {
  plugins: [react()],
  // Tests never need Tailwind: CSS imports are stubbed to empty strings. An EMPTY inline PostCSS config stops Vite from
  // loading postcss.config.mjs (its `@tailwindcss/postcss` string plugin fails to load under Vite), which `vitest related`
  // / `--changed` hit as soon as the module graph they crawl reaches app/globals.css (scripts/verify-quick-unit.mjs).
  css: { postcss: { plugins: [] } },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
      // Next.js `server-only` is a build-time guard; stub it for Vitest
      // so tests can import code that uses it (lib/notifications/email,
      // lib/audit-log) without a resolve error.
      'server-only': path.resolve(__dirname, '__tests__/stubs/server-only.ts'),
    },
  },
}

const sharedTest = {
  globals: true,
  exclude: ['e2e/**', 'node_modules/**'],
  // Vitest's default is 5s per test (and per hook: 10s). That is ~10x what the
  // slowest ordinary test needs — a full run measured 2026-10-07 had ONE test
  // over 2.5s and 17 over 1s of 18.6k — but the suite shares a Mac with other
  // sessions' dev servers, Supabase stacks and test runs, and at load averages
  // of 15-30 the CPU-bound ones (a 12-query getByRole render, a spawned node, a
  // cold module graph) stretch 3-10x. In one such run 9 tests in 4 DIFFERENT
  // files hit 5s; on rerun they passed. A timeout only ever fires on a hang, so
  // a roomier limit costs nothing when green; a real hang still fails, 10s
  // later. The one test that genuinely needs more (rate-limit-enforcement)
  // already sets its own. For the matching 1s default of Testing Library's
  // waitFor/findBy, see vitest.setup.ts.
  testTimeout: 15_000,
}

// Setup files are PER PROJECT, not shared, because the setup file is run once
// per TEST FILE and @testing-library/jest-dom is the expensive part of it:
// with one shared setup file the ~1,000 node-only files each paid to register
// DOM matchers none of them use — measured 2026-09-15, `setup` was 25s of a
// 91s local run (80s of a 460s CI run) and dropped to 2.5s with jest-dom off
// the node project. Not a single `*.test.ts` uses a jest-dom matcher (the 13
// jsdom-docblock files included) — if one ever needs them, make it a
// `.test.tsx` or import '@testing-library/jest-dom' at the top of that file
// rather than putting it back into the node setup for everyone.
//
// vitest.clock-offset.ts is the exception that IS in both lists: it is a few lines, imports nothing, and does nothing
// at all unless VITEST_CLOCK_OFFSET_DAYS is set — then it runs the clock that many days ahead so a test that hard-codes
// a date fails a week before it breaks main (.github/workflows/time-bomb.yml, nightly). First in each list so every
// other setup file and the test itself already see the shifted Date.

const maxWorkers = localMaxWorkers(process.env, os.availableParallelism())

// DOM POOL (vmForks): the dom project runs each test file in a vm context of a long-lived fork instead of a fresh fork per file.
//
// WHY: with the default forks pool every one of the ~625 dom files per CI shard paid a fork start, the module graph's Node-side load
// and a jsdom boot. vmForks keeps the worker (its Node builtins, the natively loaded jsdom module and Vitest's source-text cache) and
// builds only a new vm context + JSDOM window per file. The measured saving is recorded in .github/workflows/README.md (cost-lever history, "Sixth round, 2026-12-02").
//
// ISOLATION: Vitest forces `isolate: false` for the vm pools, but with maxWorkers >= 2 every test file is still its own task, so it
// gets a fresh vm context and a fresh JSDOM window: no DOM, localStorage or global leakage between files. What IS shared by all the
// files of one worker: Node's builtins and .node addons (net, dns, dgram), `process` (so `process.env` writes outlive a file:
// vitest.setup.ts restores it after each one), the natively loaded jsdom module and Vitest's source-text cache. Packages from
// node_modules (react, Testing Library, ...) are NOT shared: each file's vm context re-evaluates them with its own executor and
// require cache. A class from a shared piece (a Node builtin's classes, jsdom's own) is therefore the same object in two files while
// `Error`, `Event`, `Node` and the other globals are per file: an `instanceof` across that line can be false. The no-network
// guard is written for this (vitest.no-network.ts keeps its process-wide state on the patched builtin).
//
// SINGLE WORKER: with maxWorkers === 1 Vitest batches ALL files of a non-isolated pool into one task (cli-api groupSpecs, "Non-isolated
// single worker can receive all files at once"), so every file would share ONE jsdom window and leak DOM, localStorage and globals into
// the next. So the dom project stays on 'forks' whenever the EFFECTIVE worker count is 1: EW_VITEST_WORKERS=1, --maxWorkers=1 or a percent that
// rounds to 1 (50% on 2 cores), VITEST_MAX_WORKERS=1, --no-file-parallelism, or Vitest's own cores - 1 on a 2-core machine (all worked
// out by forcesSingleWorker from process.argv / env, mirroring Vitest's resolution). vitest.setup.ts still throws if a second file lands
// on a window that already ran one, for any case that slips through.
//
// MEMORY: a vm context is not freed until the worker recycles. vmMemoryLimit makes Vitest recycle a worker whose heap passes the
// limit. Its default is totalmem / workers (~3.5 GB per worker on the 7 GB CI runner), still above the ~1250 MB per worker the local
// heavy queue reserves (measured 2026-12-03), so it is set explicitly. Measured 2026-11-17: peak RSS ~1.8-1.9 GB per shard (forks: ~1.0-1.1 GB), fine on 7 GB.
const domPool = forcesSingleWorker(process.argv.slice(2), process.env, os.availableParallelism()) ? 'forks' : 'vmForks'

// FORKS-ONLY FILES: two kinds of dom test cannot run on a vm pool.
// 1. LOCATION STUBS: under a vm pool the jsdom window IS the context's global, and its `location` / `window` properties are
//    non-configurable, so vi.stubGlobal('location', …) or Object.defineProperty(window, 'location', …) (the only ways to catch a
//    reload / assign) throw "Cannot redefine property: location". Under forks Vitest copies the window's keys onto Node's global as
//    configurable properties, which is why it works there.
// 2. STREAMING SERVER RENDERS: with renderToReadableStream the stream never settles under vmForks and the test times out (CI
//    2026-12-02: both such files hung at 15 s on vmForks, passed on forks; the cause is not established). renderToStaticMarkup /
//    renderToString are synchronous and work on vmForks.
// Matching files run in the 'dom-forks' project below: same environment and setup files, fork-per-file pool. They are found
// AUTOMATICALLY, so a new test of either kind lands on forks by itself: one sync pass over the repo's *.test.tsx files (skipping
// node_modules, e2e and dot folders such as .worktrees / .next / .git), each file tested with the one regex below. If another
// non-configurable window property or another API turns out to fail the same way under vmForks, add it to the regex. The list is scanned
// once, when the config loads: in watch mode restart vitest after adding a location / window stub to a file.
const FORKS_ONLY_STUB =
  /stubGlobal\(\s*['"](location|window)['"]|defineProperty\(\s*(window|globalThis)\s*,\s*['"](location|window)['"]|renderToReadableStream/
function findForksOnlyDomFiles(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(__dirname, dir), { withFileTypes: true })) {
    const relative = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'e2e' && !entry.name.startsWith('.')) findForksOnlyDomFiles(relative, found)
    } else if (entry.name.endsWith('.test.tsx') && FORKS_ONLY_STUB.test(fs.readFileSync(path.join(__dirname, relative), 'utf8'))) {
      found.push(relative)
    }
  }
  return found
}
const domForksOnly = findForksOnlyDomFiles('')
// Vite's globs read [] and () as syntax, and route folders here are named like [detachment_id] and (auth).
const asGlob = (file: string) => file.replace(/[[\]()]/g, '\\$&')

export default defineConfig({
  test: {
    globalSetup: ['./scripts/lib/vitest-heavy-slot.mjs'],
    ...(maxWorkers ? { maxWorkers } : {}),
    vmMemoryLimit: '1500MB',
    projects: [
      {
        ...shared,
        test: {
          ...sharedTest,
          name: 'dom',
          environment: 'jsdom',
          pool: domPool,
          include: ['**/*.test.tsx'],
          exclude: [...sharedTest.exclude, ...domForksOnly.map(asGlob)],
          setupFiles: ['./vitest.clock-offset.ts', './vitest.setup.ts'],
        },
      },
      {
        ...shared,
        test: {
          ...sharedTest,
          name: 'dom-forks',
          environment: 'jsdom',
          pool: 'forks',
          include: domForksOnly.map(asGlob),
          setupFiles: ['./vitest.clock-offset.ts', './vitest.setup.ts'],
        },
      },
      {
        ...shared,
        test: {
          ...sharedTest,
          name: 'node',
          environment: 'node',
          include: ['**/*.test.ts'],
          setupFiles: ['./vitest.clock-offset.ts', './vitest.setup.node.ts'],
        },
      },
    ],
  },
})
