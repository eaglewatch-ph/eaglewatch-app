// Unit test for the Bash permission rules in `.claude/settings.json`.
//
// **Why this file exists.** Claude Code treats `:*` as the prefix wildcard ONLY
// at the END of a rule body. In the middle, the colon is LITERAL, so
// `Bash(gh pr edit:*human-approved*)` demands the text `gh pr edit:` and never
// matches `gh pr edit 123 --add-label human-approved`. Thirteen deny rules were
// hand-written that way in #1325 and silently never blocked anything (`claude
// doctor` reports it: "has a :* that is not at the end, so it is matched as a *
// wildcard (the : is literal)"). Nothing failed, so nobody noticed; the pipeline
// guard hook (`git-policy.mjs`) was the only layer actually holding. The fix is
// ` *` (space, star) in the middle. Three things are pinned here:
//
//   1. No Bash rule, in any list, has `:*` anywhere but the very end. This is the
//      regression guard — it would have caught #1325.
//   2. Each command the deny list is MEANT to stop is actually matched by some
//      deny rule, using a small matcher that mirrors Claude Code's semantics.
//      That covers the label/merge/status API routes AND the issue object
//      itself: a `labels` or `state` field sent to `issues/<n>` (the issue
//      PATCH endpoint) sets labels or closes the issue without `gh issue edit`
//      (a plain `gh issue close` is left to the hook, which checks the issue's
//      pause/rollback labels; a glob cannot). The fourteen `gh api *issues/*…` rules take `-f`/`-F`
//      before or after the path; `-f` as a substring also catches `--field` and
//      `--raw-field`, `-F` is separate (case-sensitive). The method is
//      deliberately not part of the rule: with fields `gh` defaults to POST, and
//      GitHub's REST API accepts POST on that endpoint, so `-X PATCH` is not
//      needed to close an issue. Title and body edits stay allowed.
//      Six of the fourteen are the quoted-key rules (#1596): the shell strips the
//      quotes or backslash in `-f 'state'=closed`, `-F "state"=closed` and
//      `-f state\=closed`, so gh sends `state=closed` although the text holds no
//      literal `state=`. Those rules use one `-` (not `-f`/`-F`), which covers
//      -f, -F, --field and --raw-field at once: the key spellings `state'=`,
//      `state"=` and `state\=` almost never appear in ordinary text, so the
//      broader flag match costs no false hits. The plain `state=` rules keep
//      their `-f`/`-F` split, because `state=` is common in URLs and queries.
//   3. Controls the pipeline relies on (`gh pr edit --add-label run-e2e`,
//      `gh pr view`, `gh pr checks --watch`, the local health check, read-only
//      `gh api`, title/body edits through the issue API) are NOT denied, so a
//      future over-broad glob goes red here.
//
// **What is left to the hook alone.** A rule can only read the command text. A
// body passed with `--input` (a file or stdin) is invisible to a glob, and a
// blanket deny of `--input` on `issues/` would also stop comment posts on
// `issues/<n>/comments`. The same goes for the other shell spellings of the key
// (`sta'te'=`, `st\ate=`, `$'…'` with escapes inside the key). Those shapes are
// left to the pipeline guard hook (`git-policy.mjs`), which reads the parsed
// fields and request body; the deny list is the defence-in-depth layer on top of
// it, not a replacement. Push-hook bypasses a case-sensitive glob cannot close
// are NOT covered by the hook today either; they are open residuals that neither
// layer closes (tracked as a claude-pipeline guard issue, not chased here with
// more rules): other key casings (`core.HooksPath`), `--config-env=core.hooksPath=VAR`,
// the `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` env prefixes,
// and a prior `git config core.hooksPath …`. The installed hook has no hooksPath
// or --no-verify check; on a push it only refuses non-literal `-c` words and
// tests `-c` keys against its risky-config list (remote.*.push, branch.*,
// push.default).
//
// **Known false positive (hooksPath).** The `git * -c *hooksPath*` rules match
// anywhere after `git`, so a harmless command whose text holds ` -c ` and
// `hooksPath` is denied too: `git commit -m "… git -C dir -c core.hooksPath …"`,
// `git grep -c hooksPath`, `git log -c -S hooksPath`. Narrowing the glob would
// reopen the `git -C dir -c …` shape. Reword it; for a commit message use
// `git commit -F <file>`.
//
// **Known false positive (#1597).** An inline comment body on
// `issues/<n>/comments` that mentions `labels` or `state=`, such as
// `gh api repos/o/r/issues/1/comments -f body='added the run-e2e labels'`, is
// denied. A glob cannot tell a comment body from an issue field, and deny always
// beats allow, so the only fix would be narrowing `-f*labels`, which would
// reopen evasions. Accepted: the 90-day transcript replay of #1595 found 0 such
// calls. Post that text with `gh pr comment` / `gh issue comment` (`--body-file`
// or `--body`) or `gh api …/comments -F body=@file` instead; all stay allowed
// (pinned below).
//
// `claude doctor` is the authoritative check; the matcher below only mirrors its
// documented rules so the test can run offline in CI.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

type Permissions = { allow?: string[]; ask?: string[]; deny?: string[] }
const settings = JSON.parse(readFileSync('.claude/settings.json', 'utf8')) as {
  permissions?: Permissions
}
const permissions = settings.permissions ?? {}
const deny = permissions.deny ?? []

/** The text inside `Bash(…)`, or null for a rule that is not a Bash rule. */
function bashBody(rule: string): string | null {
  const m = /^Bash\(([\s\S]*)\)$/.exec(rule)
  return m ? m[1] : null
}

/** Bash rules whose body has a `:*` that is not its final two characters. */
function midColonStarRules(rules: string[]): string[] {
  return rules.filter((rule) => {
    const body = bashBody(rule)
    if (body === null) return false
    for (let i = body.indexOf(':*'); i !== -1; i = body.indexOf(':*', i + 1)) {
      if (i !== body.length - 2) return true
    }
    return false
  })
}

/**
 * Does `command` match the Bash rule? Mirrors Claude Code:
 *  - body ending in `:*`  → prefix match on the text before it (at a word
 *    boundary, like ` *`);
 *  - otherwise            → glob, `*` = any characters (including none), every
 *    other character literal (so a `:` is literal), anchored at both ends.
 */
function ruleMatches(rule: string, command: string): boolean {
  const body = bashBody(rule)
  if (body === null) return false
  if (body.endsWith(':*')) {
    const prefix = body.slice(0, -2)
    return command === prefix || command.startsWith(`${prefix} `)
  }
  const source = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`, 's').test(command)
}

const denied = (command: string, rules: string[] = deny) =>
  rules.some((rule) => ruleMatches(rule, command))

describe('the rule checker itself (otherwise the groups below could pass vacuously)', () => {
  it('flags a mid-rule ":*" and accepts a trailing one', () => {
    expect(midColonStarRules(['Bash(gh pr edit:*human-approved*)'])).toHaveLength(1)
    expect(midColonStarRules(['Bash(gh api:*/labels*)', 'Bash(curl:*api.github.com*)'])).toHaveLength(2)
    expect(midColonStarRules(['Bash(gh pr merge:*)', 'Bash(npm ci)', 'Read(./x:*y)'])).toEqual([])
  })

  it('treats the colon as literal in the middle, which is exactly the #1325 bug', () => {
    const buggy = ['Bash(gh pr edit:*human-approved*)']
    expect(denied('gh pr edit 123 --add-label human-approved', buggy)).toBe(false)
    expect(denied('gh pr edit 123 --add-label human-approved', ['Bash(gh pr edit *human-approved*)'])).toBe(true)
  })

  it('anchors both ends and treats regex characters as literals', () => {
    expect(ruleMatches('Bash(gh api *graphql*)', 'gh api graphql -f query=q')).toBe(true)
    expect(ruleMatches('Bash(curl *api.github.com*)', 'curl https://apixgithubxcom/')).toBe(false)
    expect(ruleMatches('Bash(gh label:*)', 'gh labelx')).toBe(false)
    expect(ruleMatches('Bash(gh label:*)', 'gh label')).toBe(true)
  })

  it('reads a real, non-trivial rule set', () => {
    const all = [...(permissions.allow ?? []), ...(permissions.ask ?? []), ...deny]
    expect(all.filter((r) => bashBody(r) !== null).length).toBeGreaterThanOrEqual(40)
    expect(deny.length).toBeGreaterThanOrEqual(17)
  })
})

describe('.claude/settings.json Bash rules', () => {
  it('no Bash rule (allow, ask, deny) has ":*" anywhere but its end', () => {
    const offenders = (['allow', 'ask', 'deny'] as const).flatMap((list) =>
      midColonStarRules(permissions[list] ?? []).map((rule) => `${list}: ${rule}`),
    )
    expect(offenders, 'use " *" (space, star) in the middle of a rule — ":*" is only a wildcard at the end').toEqual([])
  })
})

describe('deny rules block what they are meant to block', () => {
  const MUST_DENY = [
    // label approvals and removing needs-human
    'gh pr edit 123 --add-label human-approved',
    'gh pr edit 123 --add-label test-change-approved',
    'gh pr edit 123 --remove-label needs-human',
    'gh issue edit 9 --add-label pipeline-pause',
    'gh issue edit 9 --add-label human-approved',
    'gh issue edit 9 --add-label test-change-approved',
    'gh issue edit 9 --remove-label needs-human',
    // raw GitHub API routes around the gh wrappers
    'curl -s -X POST https://api.github.com/repos/o/r/issues/1/labels',
    'wget -qO- https://api.github.com/repos/o/r',
    'gh api repos/o/r/issues/1/labels -f labels[]=x',
    'gh api graphql -f query=q',
    'gh api -X PUT repos/o/r/pulls/1/merge',
    'gh api repos/o/r/statuses/abc -f state=success',
    // labels or state set through the issue object itself (PATCH, or POST: with
    // fields gh defaults to POST and GitHub accepts that for this endpoint too)
    "gh api -X PATCH repos/o/r/issues/1 -f 'labels[]=human-approved'",
    'gh api -X PATCH repos/o/r/issues/1 -f state=closed',
    'gh api --method PATCH repos/o/r/issues/1 -F state=closed',
    "gh api repos/o/r/issues/1 -X PATCH --field 'labels[]=needs-human'",
    "gh api -f 'labels[]=x' -X PATCH repos/o/r/issues/1",
    'gh api repos/o/r/issues/1 --raw-field state=closed',
    'gh api -X PATCH repos/o/r/issues/1 -f labels\\[\\]=human-approved',
    "gh api -X PATCH repos/o/r/issues/1 -F 'labels=pipeline-pause'",
    // field before the path, one case per rule so each of the eight is pinned
    "gh api -F 'labels=x' -X PATCH repos/o/r/issues/1",
    'gh api -f state=closed -X PATCH repos/o/r/issues/1',
    'gh api -F state=closed -X PATCH repos/o/r/issues/1',
    // quoted or escaped state key (#1596): the shell strips the quotes or the
    // backslash, so gh sends state=closed without the text ever holding `state=`
    "gh api -X PATCH repos/o/r/issues/1 -f 'state'=closed",
    'gh api -X PATCH repos/o/r/issues/1 -F "state"=closed',
    'gh api -X PATCH repos/o/r/issues/1 -f state\\=closed',
    "gh api repos/o/r/issues/1 --field 'state'=closed",
    'gh api repos/o/r/issues/1 --raw-field "state"="closed"',
    // field before the path, one case per new before-path rule
    "gh api -f 'state'=closed -X PATCH repos/o/r/issues/1",
    'gh api -F "state"=closed repos/o/r/issues/1',
    'gh api -f state\\=closed repos/o/r/issues/1',
    // trailing ":*" rules keep working
    'gh pr merge 12 --squash',
    // two repo selectors on one `gh issue` line: the guard hook checks the
    // pause/rollback labels in the FIRST repo while gh acts on the LAST, so a
    // close of a merge-holding issue could pass the label lookup (#279 R1-B1)
    'gh issue close 5 -R other/repo -R o/r',
    'gh issue -R other/repo close 5 -R o/r',
    'gh issue close 5 -R other/repo --repo o/r',
    'gh issue close 5 --repo other/repo -R o/r',
    'gh issue close 5 --repo=other/repo --repo=o/r',
    'gh label create x',
    // pre-push bypass (public-copy prep): skipping the hook skips its publication guard (--no-verify, its unique long-option prefixes, git -C / git -c core.hooksPath). `-n` is --dry-run for push, not a bypass, so it is not denied
    'git push --no-verify',
    'git push --no-verify origin HEAD',
    'git push origin HEAD --no-verify',
    'git push -u origin agent/x --no-verify',
    'git push --no-veri origin HEAD',
    'git push origin HEAD --no-v',
    'git -C ../other push --no-verify',
    'git -C ../other push origin HEAD --no-veri',
    'git -c core.hooksPath=/dev/null push',
    'git -c core.hooksPath=/dev/null push origin HEAD',
    'git -c core.hookspath=/dev/null push',
    // another global option first (the shape agents use: git -C <worktree>)
    'git -C ../other -c core.hooksPath=/dev/null push',
    'git -C ../other -c core.hookspath=/dev/null push origin HEAD',
  ]

  it.each(MUST_DENY)('denies: %s', (command) => {
    expect(denied(command)).toBe(true)
  })

  // The new rules must not catch an ordinary push, or every agent push would be refused (a deny beats an allow).
  it.each([
    'git push',
    'git push -u origin agent/public-copy-prep-ci',
    'git push origin HEAD',
    'git push --force-with-lease origin agent/x',
    'git push origin feature/new-name',
  ])('still allows: %s', (command) => {
    expect(denied(command)).toBe(false)
  })
})

describe('each quoted-key rule (#1596) is present and does its own work', () => {
  // One sample per rule, matched by THAT rule: deleting any one rule goes red even
  // while the others would still deny the same command.
  const QUOTED_KEY_RULES: [string, string][] = [
    ["Bash(gh api *issues/*-*state'=*)", "gh api -X PATCH repos/o/r/issues/1 -f 'state'=closed"],
    ["Bash(gh api *-*state'=*issues/*)", "gh api -f 'state'=closed -X PATCH repos/o/r/issues/1"],
    ['Bash(gh api *issues/*-*state"=*)', 'gh api -X PATCH repos/o/r/issues/1 -F "state"=closed'],
    ['Bash(gh api *-*state"=*issues/*)', 'gh api -F "state"=closed repos/o/r/issues/1'],
    ['Bash(gh api *issues/*-*state\\=*)', 'gh api -X PATCH repos/o/r/issues/1 -f state\\=closed'],
    ['Bash(gh api *-*state\\=*issues/*)', 'gh api -f state\\=closed repos/o/r/issues/1'],
  ]

  it.each(QUOTED_KEY_RULES)('has %s and it matches: %s', (rule, command) => {
    expect(deny).toContain(rule)
    expect(ruleMatches(rule, command)).toBe(true)
  })
})

describe('commands the pipeline relies on are not denied', () => {
  const MUST_ALLOW = [
    'gh pr edit 123 --add-label run-e2e',
    'gh pr view 123',
    'gh api repos/o/r/pulls/1/files',
    // benign issue-object API use: title/body edits and read-only queries
    "gh api -X PATCH repos/o/r/issues/1 -f title='New title'",
    "gh api -X PATCH repos/o/r/issues/1 -f body='Updated body'",
    "gh api repos/o/r/issues/1 --jq '.labels[].name'",
    'gh api repos/o/r/issues/1 --jq .state',
    "gh api 'repos/o/r/issues?labels=bug&state=open'",
    'gh api -X GET repos/o/r/issues -f state=open',
    "gh api repos/o/r/issues/1/comments -f body='Looks good'",
    'gh issue edit 12 --body-file notes.md',
    'curl -s http://localhost:4000/api/health',
    'gh pr checks 12 --watch',
    // the alternatives for comment text that mentions labels or state= (#1597)
    'gh issue comment 1 --body-file note.md',
    "gh pr comment 12 --body 'added the run-e2e labels; merge-gate state=PASSED'",
    "gh issue comment 1 --body 'state=closed after the labels change'",
    'gh api repos/o/r/issues/1/comments -F body=@note.md',
    // closing a finished follow-up: a blanket `gh issue close:*` deny stopped every
    // close, even after the owner said yes. The pipeline guard hook (git-policy.mjs)
    // looks up the issue's labels and refuses a close of a pipeline-pause /
    // pipeline-rollback issue (or when the lookup fails), so the glob is not needed.
    'gh issue close 1509 -R o/r --reason completed',
    'gh issue close 5',
    // one repo selector stays allowed (the two-selector rules above must not catch these)
    'gh issue close 778 --repo o/r --reason "not planned"',
    'gh issue edit 1583 -R o/r --add-label in-progress',
    'gh issue list -R o/r --state open --search "-label:in-progress Retry"',
  ]

  it.each(MUST_ALLOW)('does not deny: %s', (command) => {
    expect(denied(command)).toBe(false)
  })
})

describe('known trade-off: inline comment bodies on issues/<n>/comments (#1597)', () => {
  // A glob cannot tell a comment body from an issue field, and deny beats allow.
  // Accepted, not fixed: narrowing the labels / state= rules would reopen evasions.
  const KNOWN_DENIED = [
    "gh api repos/o/r/issues/1/comments -f body='added the run-e2e labels'",
    "gh api repos/o/r/issues/1/comments -f body='merge-gate state=PASSED'",
  ]

  it.each(KNOWN_DENIED)(
    'is denied, so post such text with gh pr comment / gh issue comment (--body-file or --body) or gh api …/comments -F body=@file instead: %s',
    (command) => {
      expect(denied(command)).toBe(true)
    },
  )
})
