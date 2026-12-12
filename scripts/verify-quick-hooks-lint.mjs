#!/usr/bin/env node
// `scripts/verify.mjs --quick`, react-hooks ESLint pass: lints only the files changed since the merge-base with origin/main
// (committed + staged + unstaged + untracked) that sit under app/, components/, hooks/ or lib/ (the roots of `npm run lint:hooks`,
// which the full run executes on the whole tree). Skips (exit 0) when none is left. An unknown merge-base FAILS (exit 1,
// "git fetch origin main"), it never falls back. The rule lives in scripts/lib/quick-hooks-lint.mjs (unit-tested).
//
// When an eslint.config.* file, eslint-suppressions.json, package.json or package-lock.json changed, the result for unchanged files can change
// too, so it runs the whole-tree pass of `npm run lint:hooks` instead.
//
// Flags: --max-warnings=0 as lint:hooks. --no-warn-ignored: a file passed explicitly but ignored by the eslint config must not count
// as a warning. eslint-suppressions.json (bulk suppressions) needs no extra flag on a subset: ESLint only reports a suppression as
// unused for the files it linted, and those are the changed ones (checked empirically; see the PR notes). Files are passed as an args
// array (no shell), so odd filenames are safe.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HOOKS_LINT_ROOTS, decideQuickHooksLint } from './lib/quick-hooks-lint.mjs';
import { gatherQuickGitChanges } from './lib/quick-git-changes.mjs';

// git prints repo-root-relative paths whatever the cwd while existsSync and `git ls-files --others` resolve against it: from a subdirectory
// every committed change would fail `exists` and read as a green skip. Always work from the repo root.
process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const decision = decideQuickHooksLint({ ...gatherQuickGitChanges(), exists: existsSync });
if (!decision.ok) {
  console.error(decision.message);
  process.exit(1);
}
if (decision.skip) {
  console.log(decision.message);
  process.exit(0);
}
if (decision.whole) {
  // Same command as `npm run lint:hooks` (what the full run and CI execute).
  console.log(`verify-quick-hooks-lint: ${decision.reason}; linting the whole tree (as \`npm run lint:hooks\`)`);
  const w = spawnSync(process.execPath, ['scripts/run-heavy.mjs', 'eslint', ...HOOKS_LINT_ROOTS.map((r) => r.replace(/\/$/, '')), '--max-warnings=0'], { stdio: 'inherit' });
  process.exit(w.status ?? 1);
}
console.log(`verify-quick-hooks-lint: eslint on ${decision.files.length} changed file(s)`);
const r = spawnSync(process.execPath, ['scripts/run-heavy.mjs', 'eslint', '--max-warnings=0', '--no-warn-ignored', '--', ...decision.files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
