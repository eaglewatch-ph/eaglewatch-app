// The git output the quick-verify steps decide on (scripts/verify-quick-unit.mjs, scripts/verify-quick-hooks-lint.mjs): the
// merge-base with origin/main, `git diff --name-only --no-renames <base>` (committed + staged + unstaged, deletions included; without
// --no-renames a rename lists only its new path, hiding the old one, e.g. a renamed eslint.config.mjs) and the untracked
// files, both NUL-delimited (-z): without it git quotes a non-ASCII or special-character path (core.quotePath), which no root/extension
// filter would match, so the file would be silently skipped. Gathering only; each step applies its own rule to the raw text (decideQuickUnit, decideQuickHooksLint), which fail closed on
// a null base or a null listing.
import { spawnSync } from 'node:child_process';

export const git = (args) => {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

export function gatherQuickGitChanges() {
  const base = git(['merge-base', 'HEAD', 'origin/main'])?.trim() || null;
  return {
    base,
    diffText: base ? git(['diff', '--name-only', '--no-renames', '-z', base]) : null,
    untrackedText: git(['ls-files', '--others', '--exclude-standard', '-z']),
  };
}
