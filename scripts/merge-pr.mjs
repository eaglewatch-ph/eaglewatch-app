#!/usr/bin/env node
// Merge gate: refuse to merge a PR whose CI guards are not green — and refuse
// just as hard when a guard that SHOULD have run never reported at all.
//
// WHY THIS EXISTS ON TOP OF BRANCH PROTECTION
//
// Branch protection on main is live (since 2026-10-09, GitHub Pro) with
// enforce_admins: it REQUIRES five checks (Typecheck + Vitest, Static guards,
// Vercel, Test integrity, Hard-stop scan) for everyone, the owner included.
// Before that the repo was private on the Free plan, every guard in
// .github/workflows/ was ADVISORY, and main went down three times behind that
// gap (#735, #751, and once before), every time a migration that could not
// replay from zero. See scripts/check-migration-replay-guard.mjs.
//
// Branch protection only knows the always-on required set. The path-filtered
// guards (migration replay, SQL arms, db-authz, …) cannot be required — a
// required check that never reports hangs the PR forever — so GitHub cannot
// tell "this guard was owed and never ran" from "not required". This script
// can: `npm run merge -- 758` instead of clicking the green button. It is the
// DEFAULT path, and the only one that checks the path-filtered guards.
//
// THE PART THAT IS NOT JUST A NAG — MISSING CHECKS BLOCK TOO
//
// Every guard workflow is `paths`-filtered, so "no red X" has two very
// different meanings: the guard ran and passed, or the guard never ran. A
// migration PR whose replay job silently did not trigger looks exactly as green
// as one that replayed clean. scripts/lib/expected-checks.mjs re-derives, from
// the PR's changed files, which guards were obliged to report — and a guard
// that owed us a verdict and never gave one is a BLOCK, not a pass.
//
// This script is only the PREVENTION half. Because nothing can actually stop a
// merge here, .github/workflows/merge-audit.yml re-runs the same verdict after
// the fact on every merged PR and files an issue when one landed around this
// gate. Both halves import the same module so they cannot drift apart.
//
// USAGE
//   npm run merge -- <pr-number>     # gate, then squash-merge (GitHub removes the branch)
//   npm run merge                    # infer the PR from the current branch
//   npm run merge -- 758 --dry-run   # report the verdict, merge nothing
//   npm run merge -- 758 --no-update # refuse stale checks instead of updating
//   npm run merge -- 758 --max-updates=6 # allow up to 6 branch updates (default 4)
//   npm run merge -- 758 --strict-fresh  # always update a stale branch (no skip, see below)
//   npm run merge -- 758 --no-update --expect-head <sha>
//                                    # the autonomous pipeline's form (below)
//   npm run merge -- 758 --ignore-hold --reason "<why>"
//                                    # merge past another PR's merge-hold (below); the reason is posted on the PR
//
// FOR THE AUTONOMOUS PIPELINE (added 2026-10-06)
//
// The ship/verify pipeline merges with `npm run merge -- {pr} --no-update
// --expect-head {sha}`, where {sha} is the head it reviewed:
//   --expect-head <sha>  the FULL 40-hex sha (`--expect-head=<sha>` works too). An
//     abbreviated sha is a usage error: a 7-character prefix can be brute-forced.
//     Compared by equality.
//     Refuses (exit 1) if the PR's head is not that commit — at the start, when
//     the checks were read, and again immediately before `gh pr merge` — and the
//     merge itself is still pinned with --match-head-commit to the FULL head sha
//     that matched. A pinned run never updates the branch (that would be a new
//     head); pair it with --no-update so the intent is spelled out.
//   Labels it honours (re-read right before the merge, so one added while the
//   checks were running still stops it): `awaiting-review` and
//   `pipeline-blocked` refuse; `needs-human` refuses UNLESS the PR also has
//   the approval label (name in lib/merge-gate.mjs; spelled out here, it made the
//   pipeline's merge guard refuse this script) AND its latest `labeled` event was made by an
//   approver (the repo owner here) — the owner adds it and runs `npm run merge`
//   themselves. The "Hard-stop scan" status, which must be green for this head,
//   carries the timing half. A "Test integrity" / "Hard-stop scan" status counts
//   only if github-actions[bot] posted it from the real pipeline-guards run for
//   this PR and head (see "Whose word counts" in scripts/lib/expected-checks.mjs).
//   An option it does not know is a usage error (exit 2), not silently ignored.
//
// MERGE HOLD — A COOPERATIVE QUEUE, NOT EXCLUSION (scripts/lib/merge-hold.mjs)
//
// While a hard-stop PR waits for the owner's own `npm run merge`, other sessions merge into main and
// the waiting PR goes stale (a ~25-min CI round per update). So a PR can carry the `merge-hold` label
// (`npm run merge-hold -- <pr>`; this gate also takes it for a PR it refuses as stale under --no-update /
// --expect-head). While another open, non-draft, non-`pipeline-blocked` PR's hold is ACTIVE (its latest
// `merge-hold` labeled event is under 90 min old) this gate refuses, naming that PR, its title, since when
// and the expiry (PHT). The oldest active hold goes first (a hold with an unreadable time counts as the
// oldest; ties by PR number); a PR holding its own hold is blocked only by older ones. An unreadable hold
// list, or exactly 100 of them (possibly cut off), refuses too. The check runs after the checks and
// freshness are judged and again right before `gh pr merge`. A stale PR refused under --no-update /
// --expect-head takes its own place in the queue and, with an older hold ahead, says `hold:queued-behind`:
// do not update the branch until that PR merges. --dry-run changes nothing. A successful merge removes the
// label. --ignore-hold --reason "<why>" skips ONLY this check (red checks, safety labels, head pins and
// freshness still apply) and posts the reason on the PR. BEST EFFORT: a hold placed in the seconds after the
// final read does not stop that merge, and a worktree that predates this gate runs the old gate until it pulls main.
//
// MERGE QUEUE MODE (2026-11) — ENQUEUE THE JUDGED HEAD, DO NOT MERGE IT
//
// Read ONCE per run from GitHub (`pullRequest.isMergeQueueEnabled`, GraphQL), never from a config flag: turn the
// queue off and this script is the direct merger described everywhere else in this header again. An unreadable
// answer refuses (exit 1); it is never read as "no queue", which would send a direct merge at a protected base.
// With the queue on, `gh pr merge` would only mean "merge when ready" and refuses --delete-branch, so the gate
// instead:
//   - judges the checks exactly as above: red or missing obligations still block, and so do checks that belong to
//     another head. A check that ran against an older main is NOT a block (the queue tests the merge itself on its
//     own commit), so there is no freshness wait, no branch update (also not of a draft) and no
//     `hold:queued-behind` refusal; merge-holds are not read at all (`npm run merge-hold` says "holds are not used").
//   - still waits for `pending` checks (the pipeline-guards statuses included) BEFORE it enqueues: the queue commit's
//     guard statuses are derived from the member PRs' own, and a `pending` one would cost the one automatic re-queue.
//   - enqueues with GraphQL `enqueuePullRequest` pinned by `expectedHeadOid` (GitHub refuses if the head moved: exit 1),
//     then reads the queue back for the entry AND its head, and prints `QUEUED #N head <sha> position <p>` (exit 0).
//   - `QUEUED (already)` (exit 0) when the PR is already in the queue at the expected head; `MERGED` (exit 0) when it is
//     already merged. Neither enqueues anything.
//   - --dry-run prints `QUEUE MODE: would enqueue <sha>` and changes nothing.
// Exit 0 therefore means "in the queue", not "merged": the queue merges it when its group checks pass. The pipeline's
// `P merge` (claude-pipeline queue route) runs this script as the repo's merge command in this mode, confirms the
// entry itself through GraphQL (it reads this script's exit code, not its text), and watches it.
//
// GREEN AGAINST WHICH MAIN? — STALE CHECKS ARE A BLOCK TOO
//
// A pull_request run tests GitHub's merge of the PR into main AS MAIN WAS when
// that merge was computed. #1228 and #1222 each passed alone and broke main
// together (#1234): #1228's green Vitest run had tested a main from before
// #1222 landed. So once the checks are green, the gate asks whether they ran
// against main's CURRENT tip (scripts/lib/merge-freshness.mjs). If not — and the
// stale checks do not still stand, see "NOT EVERY STALE CHECK NEEDS AN UPDATE"
// below — it runs `gh pr update-branch` (merges main into the PR branch — squash-merge
// makes that commit vanish), waits for the new runs, and judges again, up to
// MAX_BRANCH_UPDATES (4) times, or --max-updates=N (a positive whole number,
// checked before any gh call); then it refuses, naming the budget and the flag.
// Before every update after the first it waits 2, 4, 6… minutes
// (UPDATE_SETTLE_MS × updates done) for main to settle — parallel gates merge in
// bursts, so one update absorbs several merges instead of chasing each with a full
// CI round — and re-reads the head afterwards: a push in that window is judged
// afresh rather than mistaken for the update landing. A merge that failed (rate
// limited, or a transient GitHub error) with the PR still OPEN goes back through
// the whole judgement before it is repeated — checks, freshness, labels — so one
// that finds main moved takes the same update step: it counts against the budget
// and gets the same wait. --no-update refuses instead.
// The update is only ever pushed to a PR that is already out of draft and has no
// checks pending, so it cannot race a ready_for_review run into cancelling itself.
//
// A DRAFT that is already behind main is the one exception (2026-10-09): it is updated
// BEFORE `gh pr ready`. The heavy workflows skip drafts, so that update costs nothing
// and the single ready_for_review run is on the head that merges (readying first ran
// the full suite on the stale head and again after the loop updated it, ~633 billed
// min/month). Skipped under --no-update, under --expect-head (the pin IS the head) and
// for a PR carrying both `needs-human` and its approval label (the approval is a
// receipt for THIS head; a new head voids it). It counts toward --max-updates;
// --dry-run only says that a real run would do it.
//
// NOT EVERY STALE CHECK NEEDS AN UPDATE
//
// CI takes ~20 min and main can move faster than that: #1276, a migration-only
// PR, burned six update rounds, each made stale by merges that could not have
// changed its result. So for each stale required check the gate asks GitHub
// what main changed between the base that check tested and main's tip now (one
// compare call per distinct base) and keeps the check when EITHER
//   1. none of those files is one the check watches (the same `paths` that
//      oblige it in expected-checks.mjs) — docs / skill-only commits cannot
//      change a Vitest result; or
//   2. the PR changes ONLY migrations and SQL tests (supabase/migrations/**,
//      scripts/sql-arms/**, supabase/tests/**) and main changed only app code —
//      an ALLOWLIST: every file main changed is under app/, components/, lib/,
//      hooks/, public/ or docs/, has a source / asset extension (.ts .tsx .js
//      .jsx .mjs .css .md .svg .png .jpg .webp .ico) and is not a test file.
//      Anything else blocks (supabase/, scripts/, .github/, root files, package /
//      tsconfig / vitest config, and data files like .json that a validator may
//      read directly). The ~14 unit tests that read
//      migration text live under scripts/ or are test files, so a code-only main
//      change cannot change how they see the PR's SQL. The exception: a file the
//      check NAMES in its `paths` is a declared input even when it is app code
//      (SQL arms / Replay list lib/movements/status-transitions.ts, which an arm
//      reads), so main changing it leaves that check stale; Typecheck + Vitest,
//      watching only via `when: 'always'`, keeps the carve-out.
// When every stale check is kept, the gate merges exactly as for a fresh
// verdict (checks still green, PR still open and mergeable, the freshness
// re-judge before a failed merge is repeated) and says so. Anything it
// cannot read — a compare error, a status other than ahead / identical, a file
// list that may be truncated (compare lists at most 300) — keeps the check stale.
//
// THE PR'S OWN FILE LIST IS COMPLETE
//
// `gh pr view --json files` returns at most the first 100 files, so a check owed
// only by file 101+ (a migration -> Replay from zero / SQL arms) would never be
// required. The gate reads the whole list with `gh api --paginate
// pulls/<n>/files` and ties it to a head by reading the head just before and
// just after (a push in between: re-read, or refuse). GitHub stops that endpoint
// at 3000 files; a list that long is warned about, grants no database-only skip,
// and on a refresh never drops an obligation the PR already had.
// Residual risk: app code that breaks only TOGETHER with the PR's schema change
// is no longer caught by a re-run here; e2e on main and the nightly catch it
// after the merge. --strict-fresh turns all of this off.
//
// BEHIND, BUT DISJOINT (merge.behind_base: disjoint)
//
// "Typecheck + Vitest" and "Static guards" watch every non-docs file, so ANY app change on main leaves them stale — and
// under --no-update / --expect-head (the pipeline's form) the gate cannot update, so it used to refuse. When main's tip
// .claude/pipeline.yml (read by sha through the API, never the PR's or this checkout's copy) sets merge.behind_base:
// disjoint, such a run now merges anyway if, for every stale base, GitHub says the PR is mergeable, main's new files
// share no path with the PR's (case/NFC-folded; renames count both names), none matches the built-in toolchain / CI globs,
// verify.ci_proof_inputs or merge.behind_base_stale_paths, and no file main removed sits in the directory (or a parent
// of it) of a file the PR ADDS (stricter than the pipeline's tree comparison on purpose, #1698); main's tip must not move while it is judged. It logs
// "BEHIND, ACCEPTED" or "BEHIND, NOT ACCEPTED: <why>" and every other check, hold and last look still applies. A run that
// may update the branch keeps the update path. scripts/lib/merge-freshness.mjs#assessDisjointBehind; the post-merge audit
// does not judge freshness, so it needs no matching change. --strict-fresh turns this off too.
//
// Exit codes: 0 merged (or dry-run clean; in queue mode: queued / already queued) · 1 blocked · 2 usage/environment error.
//
// "Merged" means GitHub says the PR is MERGED — not that `gh` exited zero.
// `gh pr merge --delete-branch` squashed server-side and THEN checked out the
// base branch locally, which fails whenever another worktree holds it; that
// local failure was once reported as "merge refused by GitHub" on a merge that
// had already landed (#1168, #1169, #1164), and later as a WARNING after every
// such merge. The gate no longer passes --delete-branch at all: GitHub deletes
// the remote branch (delete_branch_on_merge, with a REST fallback), and the
// local branch and worktree are left alone. Exit 2 means the merge genuinely
// did not happen, or could not be confirmed. See scripts/lib/merge-outcome.mjs.
//
// THIS FILE IS ONLY THE CLI
//
// The orchestration — wait → verdict → freshness → wait/update/block/merge —
// lives in scripts/lib/merge-gate.mjs, which takes the `gh` runner and the
// clock as arguments so scripts/__tests__/merge-gate.test.ts can replay
// GitHub's responses through the real loop. Change behaviour there, not here.

import { execFileSync } from 'node:child_process'
import { execGh, runMergeGate } from './lib/merge-gate.mjs'

const gh = execGh(execFileSync)

const clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  sleepSync: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
}

const { code } = await runMergeGate({ argv: process.argv.slice(2), gh, clock, io: console })
// exitCode, not exit(): let stdout/stderr drain when they are pipes.
process.exitCode = code
