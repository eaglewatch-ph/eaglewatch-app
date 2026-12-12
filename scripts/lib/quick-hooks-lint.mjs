// Which files `scripts/verify-quick-hooks-lint.mjs` (the react-hooks ESLint pass of `verify --quick`) lints. The full run lints the
// whole tree (`npm run lint:hooks`: eslint app components hooks lib); quick lints only the files changed since the merge-base with
// origin/main, under the same roots. PR #2122: a react-hooks/exhaustive-deps error passed quick verify and only CI caught it.
// Pure (raw git output + an `exists` function in), so it is unit-testable (scripts/__tests__/quick-hooks-lint.test.ts).

export const HOOKS_LINT_ROOTS = ['app/', 'components/', 'hooks/', 'lib/']; // the roots of `lint:hooks` in package.json
// Files whose change can alter the lint result of UNCHANGED sources (rules/ignores, per-file suppression counts, the eslint and
// plugin versions): any of them in the changed list sends quick to the whole-tree pass, as `npm run lint:hooks`. The ESLint config
// is matched by pattern, root only: ESLint 9 picks the first of eslint.config.{js,mjs,cjs,ts,mts,cts}, so adding a root
// eslint.config.js beside the .mjs one (or renaming one to another) changes the rules without touching the .mjs name.
export const HOOKS_LINT_WHOLE_TREE_TRIGGERS = ['eslint-suppressions.json', 'package.json', 'package-lock.json'];
export const HOOKS_LINT_CONFIG_PATTERN = /^eslint\.config\.(?:js|mjs|cjs|ts|mts|cts)$/;
const LINTABLE = /\.(?:[cm]?[jt]sx?)$/;

/**
 * @param {{ base: string | null, diffText: string | null, untrackedText: string | null, exists: (path: string) => boolean }} input
 *   base: the merge-base with origin/main (null/empty = unknown); diffText: `git diff --name-only -z <base>`;
 *   untrackedText: `git ls-files --others --exclude-standard`; both NUL-delimited (-z); exists: does the path still exist (deleted files are dropped)
 * @returns {{ ok: false, skip: false, message: string } | { ok: true, skip: true, message: string } | { ok: true, skip: false, whole: false, files: string[] } | { ok: true, skip: false, whole: true, reason: string }}
 */
export function decideQuickHooksLint({ base, diffText, untrackedText, exists }) {
  // Fail closed, never fall back to HEAD: diffing a committed branch against itself reads "nothing changed" and goes green unlinted.
  if (typeof base !== 'string' || base.trim() === '') {
    return { ok: false, skip: false, message: 'verify-quick-hooks-lint: cannot find the merge-base with origin/main; run `git fetch origin main` and retry' };
  }
  if (diffText === null || untrackedText === null) {
    return { ok: false, skip: false, message: 'verify-quick-hooks-lint: git failed; cannot tell what changed' };
  }
  const changed = [...new Set([diffText, untrackedText].flatMap((l) => l.split('\0')).filter(Boolean))];
  const trigger = changed.find((f) => HOOKS_LINT_WHOLE_TREE_TRIGGERS.includes(f) || HOOKS_LINT_CONFIG_PATTERN.test(f));
  if (trigger) {
    return { ok: true, skip: false, whole: true, reason: `${trigger} changed, which can change the result for unchanged files` };
  }
  const files = changed
    .filter((f) => HOOKS_LINT_ROOTS.some((r) => f.startsWith(r)) && LINTABLE.test(f) && !f.split('/').includes('node_modules') && exists(f))
    .sort();
  if (files.length === 0) {
    return { ok: true, skip: true, message: 'verify-quick-hooks-lint: no changed file under app/, components/, hooks/ or lib/; skipped.' };
  }
  return { ok: true, skip: false, whole: false, files };
}
