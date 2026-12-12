#!/usr/bin/env node
// `scripts/verify.mjs --quick`, unit step: runs only the Vitest tests related to the source files that changed since the
// merge-base with origin/main (committed + staged + unstaged + untracked, deletions and non-source files included). Skips cleanly
// (exit 0) only when the merge-base is known and nothing at all changed. Otherwise it runs the tests related to the changed source files PLUS the tests that scan the
// whole repo (scripts/lib/quick-unit-scan-tests.mjs): `vitest related` can never relate those to a change, and they read SQL, YAML and
// removed pages, so a change with no source file (SQL-only, deletion-only) still runs them. The full run (`npx vitest run`) is what proves the suite; this is the fast quick-verify subset.
//
// This script only gathers git output and exits on the result of decideQuickUnit() (scripts/lib/quick-unit-scan-tests.mjs), where the
// rule lives and is unit-tested. An unknown merge-base FAILS (exit 1, "git fetch origin main"), it never falls back to HEAD: that would
// diff a committed branch against itself, read "nothing changed" and go green having run no test (same as verify-sql-arms-cached.mjs).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { git, gatherQuickGitChanges } from './lib/quick-git-changes.mjs';
import { decideQuickUnit, findScanTests } from './lib/quick-unit-scan-tests.mjs';

// git prints repo-root-relative paths whatever the cwd while existsSync, `git ls-files` and the retried-tests file resolve against it: started
// in a subdirectory every committed change failed `exists`, only that subdirectory's scan tests were found, and the skip file landed under it
// (#2138). Anchor on the root of the repo the CWD is in, NOT on this script's location: scripts/__tests__/verify-steps.test.ts runs the real
// script against a temp repo as cwd. Outside a git repo (rev-parse fails) the cwd stays as it is: the merge-base lookup below then fails
// too and decideQuickUnit() fails closed with "git fetch origin main", so there is no green skip to fall into.
const repoRoot = git(['rev-parse', '--show-toplevel'])?.trim();
if (repoRoot) process.chdir(repoRoot);

// base + committed/staged/unstaged diff (deletions included) + untracked files, shared with verify-quick-hooks-lint.mjs
const { base, diffText, untrackedText } = gatherQuickGitChanges();
const decision = decideQuickUnit({
  base,
  diffText,
  untrackedText,
  exists: existsSync,
  scanTests: () => {
    const tracked = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
    if (tracked === null) {
      console.error('verify-quick-unit: git ls-files failed; cannot find the whole-repo scan tests');
      process.exit(1);
    }
    return findScanTests(tracked.split('\0').filter(Boolean), (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null));
  },
});

if (!decision.ok) {
  console.error(decision.message);
  process.exit(1);
}
if (decision.skip) {
  // No vitest run means no reporter run; verify (step.quickWritesWarnFile) still expects the retried-tests file, so write the
  // reporter's empty-list format (scripts/verify-vitest-flaky-reporter.mjs, same default path and VERIFY_RETRIED_FILE override).
  const file = resolve(process.cwd(), process.env.VERIFY_RETRIED_FILE || '.verify/vitest-retried.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ version: 1, retried: [] }, null, 2)}\n`);
  console.log(decision.message);
  process.exit(0);
}
const { changed, sources, run } = decision;
console.log(`verify-quick-unit: ${changed.length} changed path(s) vs ${base.slice(0, 9)}: ${sources.length} source file(s) + ${run.length - sources.length} whole-repo scan test(s)`);
// `--retry=2`, as the full run (scripts/verify.mjs `unit` step): the scan tests now run on every quick verify, and a few of them
// (e.g. lib/ai-grammar/__tests__/model-call-contract.test.ts) hit the 15 s timeout at the shared Mac's load peaks. A genuinely broken
// test still fails all three attempts. The flaky reporter (as the full run) records each retried test so verify reports it as a warning.
const r = spawnSync('npx', ['vitest', 'related', '--run', '--retry=2', '--reporter=default', '--reporter=./scripts/verify-vitest-flaky-reporter.mjs', '--passWithNoTests', ...run], { stdio: 'inherit' });
process.exit(r.status ?? 1);
