// Which Vitest files `scripts/verify-quick-unit.mjs` (quick verify's unit step) must run on EVERY quick verify.
//
// `vitest related` runs the tests that import a changed file. A test that scans the repo (walks directories and reads the
// files it finds, instead of importing what it checks) is never "related" to a change, so a new page, route or migration
// that breaks it went unnoticed until CI (PR #1841: __tests__/rate-limit-enforcement.test.ts, lib/nav/__tests__/dashboard-links.test.ts
// and lib/nav/breadcrumbs/__tests__/page-routes.test.ts all went red after review).
//
// Detection is by source, so a new scan test is picked up with no list to maintain. A test file counts when
//   1. its own source walks the filesystem (SCAN: readdir/readdirSync, opendir/opendirSync, globSync, fs.glob, or an import of
//      glob / tinyglobby / fast-glob), or
//   2. one of the modules it imports by a relative path does (page-routes.test.ts delegates its walk to scripts/gen-page-routes.mjs), or
//   3. it carries the opt-in marker comment `// verify-quick: always` (for a scan the patterns cannot see, e.g. a helper two
//      imports away).
// It is deliberately a superset: a test that lists a temp directory also matches. That only costs a few extra seconds.
// One scan test is conditional, because it costs minutes, not seconds: SQL_ARMS_CACHE_TEST (below) matches only through readdirSync on temp
// dirs, but its slow part re-traces every real spec (#2893: 120 s timeout under machine load). planQuickUnit drops it from the scan tests
// unless the change touches an sql-arms input. CI's full `vitest run` is unaffected: this module only decides what quick verify runs.
//
// Pure: takes the tracked paths and a read function (findScanTests) or the raw git output and an `exists` function (decideQuickUnit),
// so it is unit-testable (scripts/__tests__/quick-unit-scan-tests.test.ts).

import { needsSqlArms } from './sql-arms-deps.mjs';

export const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
export const TEST_FILE = /\.test\.tsx?$/;
const SKIP_PREFIX = ['e2e/', 'scripts/pipeline/']; // the same exclusions verify-quick-unit applies to changed files
// Shared with scripts/lib/ci-unit-reach.mjs (the CI planner, scripts/ci-unit-plan.mjs): ONE definition of "walks the filesystem", of
// the opt-in marker, of how a relative import resolves and of the sql-arms dependency tests, so the planner and quick verify cannot drift.
export const SCAN =
  /\b(?:readdir|opendir)(?:Sync)?\s*\(|\bglobSync\b|\bfs\.(?:promises\.)?glob\s*\(|(?:from\s*|require\s*\(\s*|import\s*\(\s*)['"](?:glob|tinyglobby|fast-glob)['"]/;
export const OPT_IN = /^\s*\/\/\s*verify-quick:\s*always\b/m;
export const IMPORT = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
export const EXTENSIONS = ['', '.ts', '.tsx', '.mjs', '.js', '.cjs', '/index.ts', '/index.tsx', '/index.mjs', '/index.js'];

// The sql-arms dependency tests guard inputs they only read as text or via a glob (a scripts/sql-arms spec, a docs/runbooks SQL runbook), so
// `vitest related` cannot relate them to such a change (the ledger of that check lives in scripts/lib/sql-arms-deps.mjs). They run, in addition
// to the scan tests, whenever the change touches one of those inputs or that module itself.
export const SQL_ARMS_DEPS_TESTS = [
  'scripts/__tests__/sql-arms-deps-ci-coverage.test.ts',
  'scripts/__tests__/sql-arms-deps-completeness.test.ts',
  'scripts/__tests__/sql-arms-deps.test.ts',
];
export const touchesSqlArmsDeps = (p) => p.startsWith('scripts/sql-arms/') || /^docs\/runbooks\/[^/]+\.sql$/.test(p) || p === 'scripts/lib/sql-arms-deps.mjs';

// A scan test by the SCAN pattern (readdirSync on temp dirs) whose slow part, "every real spec", imports and traces every spec under
// scripts/sql-arms/ and the migrations they read. It reads nothing else, so quick verify runs it only when the change touches an input of
// the sql-arms step (the ledger SQL_ARMS_DEP_GLOBS in scripts/lib/sql-arms-deps.mjs: supabase/migrations/**, scripts/sql-arms/**, the runner
// libs ...) or its own fixtures, or the test itself / a module it imports (those reach it through `vitest related`, as changed sources).
export const SQL_ARMS_CACHE_TEST = 'scripts/__tests__/sql-arms-cache.test.ts';
// ... and the fixture trees the test passes to traceSpec as roots (plain/, race-arm/ ...): outside SQL_ARMS_DEP_GLOBS, but a change there changes its answer.
const SQL_ARMS_CACHE_FIXTURES = 'scripts/__tests__/fixtures/sql-arms-cache/';

export const isSkipped = (p) => SKIP_PREFIX.some((s) => p.startsWith(s)) || p.split('/').includes('node_modules');

// posix-normalise `dir/rel` (rel starts with ./ or ../); null when it climbs out of the repo
export function resolveRelative(dir, rel) {
  const out = dir ? dir.split('/') : [];
  for (const seg of rel.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join('/');
}

/** The tracked file an import specifier of `dir/<file>` names (a relative path, extension and /index probing as Vite does), or undefined. */
export function resolveImport(tracked, dir, spec) {
  const base = resolveRelative(dir, spec);
  return base === null ? undefined : EXTENSIONS.map((e) => base + e).find((c) => tracked.has(c));
}

/**
 * @param {string[]} trackedPaths repo-relative, posix paths of every tracked file
 * @param {(path: string) => string | null} read file source, or null when unreadable
 * @param {{ skip?: (path: string) => boolean }} [opts] skip: which paths are not considered (default: quick verify's exclusions)
 * @returns {string[]} sorted, unique scan-test paths
 */
export function findScanTests(trackedPaths, read, { skip = isSkipped } = {}) {
  const tracked = new Set(trackedPaths);
  const walks = new Map(); // module path -> does its own source walk the filesystem
  const moduleWalks = (p) => {
    if (!walks.has(p)) walks.set(p, SCAN.test(read(p) ?? ''));
    return walks.get(p);
  };
  const found = new Set();
  for (const p of tracked) {
    if (!TEST_FILE.test(p) || skip(p)) continue;
    const src = read(p);
    if (src === null) continue;
    if (SCAN.test(src) || OPT_IN.test(src)) {
      found.add(p);
      continue;
    }
    const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    for (const m of src.matchAll(IMPORT)) {
      const target = resolveImport(tracked, dir, m[1]);
      if (target && !TEST_FILE.test(target) && moduleWalks(target)) {
        found.add(p);
        break;
      }
    }
  }
  return [...found].sort();
}

/**
 * What quick verify's unit step runs. The decision is made on ANY change since the merge-base (SQL, YAML, a deleted page ...),
 * not only on source files: the scan tests read exactly those inputs, so they must run whenever something changed.
 * @param {{ changed: string[], sources: string[], scanTests: string[], exists?: (path: string) => boolean }} input
 *   changed: every path that changed (committed, staged, unstaged, untracked), deletions and non-source files included;
 *   sources: the changed, still-existing source files `vitest related` can relate; scanTests: findScanTests() output;
 *   exists: filters the SQL_ARMS_DEPS_TESTS below (default: all exist)
 * @returns {{ run: string[] }} files for `vitest related`; empty means nothing to run (a listed test file is related to itself)
 */
export function planQuickUnit({ changed, sources, scanTests, exists = () => true }) {
  if (changed.length === 0) return { run: [] };
  const conditional = changed.some(touchesSqlArmsDeps) ? SQL_ARMS_DEPS_TESTS.filter((t) => exists(t)) : [];
  // the sql-arms cache test is a scan test only by accident (temp-dir readdir): keep it out unless an sql-arms input changed
  const scans = needsSqlArms(changed) || changed.some((p) => p.startsWith(SQL_ARMS_CACHE_FIXTURES)) ? scanTests : scanTests.filter((t) => t !== SQL_ARMS_CACHE_TEST);
  return { run: [...new Set([...sources, ...scans, ...conditional])] };
}

/**
 * The whole decision of quick verify's unit step, from raw git output; scripts/verify-quick-unit.mjs only gathers that output, calls this
 * and exits on the result, so the tests exercise the rule that actually decides.
 *
 * Fail closed: an unknown merge-base (origin/main not fetched, a single-branch clone, unrelated histories ...) is an ERROR (the script
 * exits 1 and says to fetch), never "nothing changed". Falling back to HEAD would diff a fully committed branch against itself, report
 * nothing changed and go green without running a test. Same rule and message as scripts/verify-sql-arms-cached.mjs. Likewise a null git
 * listing (git failed) is an error. The unit step skips (exit 0) only when the base is known AND the diff and the untracked list are empty.
 * @param {{
 *   base: string | null, diffText: string | null, untrackedText: string | null,
 *   exists: (path: string) => boolean, scanTests: string[] | (() => string[])
 * }} input
 *   base: the merge-base with origin/main, or null/empty when it could not be found;
 *   diffText: `git diff --name-only -z <base>` (NUL-delimited; committed + staged + unstaged, deletions INCLUDED); untrackedText: `git ls-files --others --exclude-standard -z` (NUL-delimited);
 *   exists: does the path still exist (a deleted path is a change but never a source); scanTests: findScanTests() output, or a function
 *   returning it (only called when something changed, so a skip never reads the whole repo)
 * @returns {{ ok: false, skip: false, message: string }
 *   | { ok: true, skip: true, message: string, changed: string[], sources: string[], run: string[] }
 *   | { ok: true, skip: false, changed: string[], sources: string[], run: string[] }}
 */
export function decideQuickUnit({ base, diffText, untrackedText, exists, scanTests }) {
  if (typeof base !== 'string' || base.trim() === '') {
    return { ok: false, skip: false, message: 'verify-quick-unit: cannot find the merge-base with origin/main; run `git fetch origin main` and retry' }
  }
  if (diffText === null || untrackedText === null) {
    return { ok: false, skip: false, message: 'verify-quick-unit: git failed; cannot tell what changed' }
  }
  const changed = [...new Set([diffText, untrackedText].flatMap((l) => l.split('\0')).filter(Boolean))].sort();
  const sources = changed.filter((f) => SOURCE.test(f) && !isSkipped(f) && exists(f));
  if (changed.length === 0) {
    return { ok: true, skip: true, message: 'verify-quick-unit: nothing changed; nothing to run.', changed, sources, run: [] };
  }
  const { run } = planQuickUnit({ changed, sources, scanTests: typeof scanTests === 'function' ? scanTests() : scanTests, exists });
  return { ok: true, skip: false, changed, sources, run };
}
