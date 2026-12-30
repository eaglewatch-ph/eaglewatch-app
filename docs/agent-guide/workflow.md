<!-- claude-pipeline:start -->
## Agent pipeline (global `review` / `verify` skills)

- **All code changes go through `review`** (branch → tests → quick check → draft PR → Codex review loop,
  with Fable on medium/high-risk and sensitive paths → review-complete marker → ready → CI → owner merge),
  unless the user opts out for the session (`PIPELINE_OFF=1 claude`, or says "don't use the pipeline").
  It replaced `ship` in pipeline revision Phase 4 (2026-11): no full local verify, no session final gate,
  no session prod-watch. Settings: `.claude/pipeline.yml`; quick check: `node scripts/verify.mjs --quick`
  (report in `.verify/report.json`); CI is the full proof.
- **Never push to `main`** (docs included — they go through a PR too; on a docs-only PR the
  `Typecheck + Vitest` check still runs and reports, but skips its typecheck and test steps) and never
  force-push. **Merging is the owner's**: either the owner says "merge" in chat for the exact head the
  review handed over (`Head <sha12> · items none · repo …` + the 🔀 line) and the session runs
  `P merge --pr <n> --owner-go` (hard-stop PRs included, below), or — when a blocking item makes
  `--owner-go` refuse — the owner runs `npm run merge -- <pr> --expect-head <sha>` themselves. An agent
  never runs `npm run merge` or `gh pr merge` on its own. A merged PR's migrations are applied after the
  merge on either path: "Schema changes" (`schema.md`).
- **`Cross-model review` status**: `P review-complete` posts the review-complete marker comment; the
  `Pipeline guards` workflow turns it into the `Cross-model review` status on that head. A later push
  needs another review round and another marker.
- **E2E on a PR**: `review` adds `run-e2e` to a high-risk PR (`risk.high_risk_paths`: migrations, auth/RLS,
  payroll, biometrics, pipeline files …) just before `gh pr ready`. No draft event starts E2E. The suite
  runs once per opt-in: the label added to a ready PR, or a labelled PR marked ready. A later push does not
  re-run it (it only cancels a run in flight on the stale head); the merge queue runs it again on the tree
  that lands (`e2e.yml`). Anyone may add the label to any other PR that needs a browser proof.
- **Never claim something is done without `verify` evidence**: the verify report table, the new
  tests that cover the change, and screenshots for UI changes.
- **Agents never use production data, keys or URLs and never run prod-writing scripts; a
  production migration goes live only on the owner's go: their "merge" of its PR where
  auto-apply is on, otherwise an explicit go for that migration.**
  Migrations ship as files in a PR; the order (auto-apply after the merge, an explicit go before
  it, the effect check) is in "Schema changes" (`schema.md`) and skill `eaglewatch-db-changes`.
- **Hard-stop PRs** (migrations, auth/RLS/permissions, secrets/env, pipeline files, major
  dependency upgrades, sensitive personal data — payroll, biometrics, medical — and the project
  extras in `.claude/pipeline.yml`) are owner-merge items (`owner_approval: chat`, owner rule
  2026-10-12): CI passes and no approval label is used. `review` stops after CI, names the protected
  areas and asks for the owner's "merge", which covers them (the `npm run merge` line only when
  `--owner-go` refuses). Never ask the owner to add an approval label.
  `npm run merge` still refuses a leftover `needs-human` (only the owner removes it) and always refuses
  `awaiting-review` / `pipeline-blocked`.
- `verify` resets a dedicated local Supabase (`eaglewatch-pipeline`, own ports), never the shared
  `e2e-ci` stack. Synthetic test data only.
<!-- claude-pipeline:end -->

- A `--only` run that includes `db-grants`, `build` or `e2e` but not `db` skips the reset and runs against whatever
  schema the last reset left on the shared `eaglewatch-pipeline` stack (any worktree's). verify compares the stack's
  applied migrations with this checkout's once per run and adds a report warning on a mismatch (never a failure);
  re-run with `--only db,<those steps>` for a result that reflects this branch
  (`scripts/lib/pipeline-stack-freshness.mjs`). Full runs always reset first.

### Merge hold (cooperative lock for owner merges)

While a hard-stop PR waits for the owner (their chat "merge", or `npm run merge` when owner-go refuses), other merges move main and make it stale
(one ~25-min CI round per update). The `merge-hold` label is a cooperative lock against that.

**While GitHub's merge queue is on for `main`, holds are not used:** `npm run merge-hold` prints `merge queue on:
holds are not used` and exits 0 (neither `confirmed` nor `NOT confirmed`), and the queue tests each PR on top of main
instead. Whether it is on comes only from GitHub (`npm run merge-hold -- --status <pr>` asks). A PR opened before the
queue was switched on may need a one-time catch-up first: see `.github/workflows/README.md` → "Merge queue" → "On, off
and rollback". With the queue off, everything below applies:

- **Hand-off step.** When a session hands the owner a hard-stop PR to merge (their chat "merge", or the `npm run merge` fallback when owner-go refuses), it first runs
  `npm run merge-hold -- <pr>` and reports the line it prints (`confirmed` or `NOT confirmed`; the latter exits 1 and
  means the PR is NOT holding). It never merges and is not the owner-reserved merge command. The PR text says a hold
  pauses other merges for up to 90 minutes.
- **What it does.** While a hold is active (the latest `merge-hold` labeled event under 90 min old), every other
  `npm run merge` refuses, naming the holding PR, its title, held-since and expiry (PHT). The oldest hold goes first;
  the PR holding its own hold is stopped only by older ones. Drafts and `pipeline-blocked` PRs never hold. An
  unreadable list, or exactly 100 holds (possibly cut off), refuses too. `npm run merge-hold -- --status` lists them;
  `--status <pr> --json` prints one JSON line `{"pr":N,"blockedBy":[{number,title,since,expires}]}` for tools (exit 2 and
  nothing on stdout when the list is unreadable).
- **Taking and keeping it.** Taking an active hold again is a no-op (retries never extend it); an expired one is
  renewed. `npm run merge` also takes the hold for a PR it refuses as stale under `--no-update` / `--expect-head`
  (never under `--dry-run`), and when an older hold is ahead says `hold:queued-behind #A`: do NOT update the branch
  until #A merges. A successful merge removes the label.
- **Abandoning or overriding.** Release with `npm run merge-hold -- <pr> --release --reason "<why>"` (works only from the PR's own
  branch/worktree, or a detached checkout whose HEAD is exactly the PR's current head sha; any other session lets it expire after 90 minutes or leaves it to the owner). `npm run merge -- <pr> --ignore-hold
  --reason "<why>"` skips only the hold check (red checks, safety labels, head pins and freshness still refuse) and
  posts the reason on the PR. The shared token hides who did it, hence the reasons.
- **Strength and rollout.** Best-effort, not exclusion: a hold placed in the seconds after a merge's final read does
  not stop that merge (GitHub has no compare-and-swap). The gate runs from the worktree that invokes it, so a
  worktree that predates this change runs the old gate (no hold check) until it pulls main, and a merge process
  already running keeps the gate it imported. The lock is reliable once running merges have finished and active
  worktrees have pulled main; until then it is advisory for those sessions.

### No checks at the end of a turn

`.claude/settings.json` has no Stop hook (removed in the pipeline revision's Phase 1, 2026-10, to cut
load on the shared Mac: every open terminal used to run `verify --quick` after each reply). Nothing
runs when a turn ends. Run `node scripts/verify.mjs --quick` yourself on the area you changed, once,
before you push; CI is the proof after that. Its coverage depends on the PR: the always-on checks run on
every PR, the database workflows only when their `paths` match, and E2E only with the `run-e2e` label
(see `.github/workflows/README.md`). Quick verify plus the always-on checks is NOT a full verify.
The old hook's script (`stop-verify`) was un-vendored in Phase 5 and the
`stop_queue_wait_minutes` allowance dropped from `.claude/pipeline.yml`.
`scripts/__tests__/verify-steps.test.ts` fails if either, or any hook that runs verify or other checks,
comes back.

### Production smoke (GitHub Actions, not the session)

`production.watch: workflow` (`.claude/pipeline.yml`): production is smoked by GitHub Actions
(`prod-smoke.yml`) after every Production deploy and once a day at 06:23 Manila as a safety net (every
6 hours until pipeline revision Phase 5), not by the `review` session (after a merge it only applies the
PR's migrations, see `schema.md`). The
workflow posts its verdict on the merged PR and **never rolls back** (it only recommends the
`vercel rollback` command). Two blocked scheduled runs in a row (about two days) file a
`prod-smoke-blind` issue; two scheduled runs in a row that end `backend-down` (Supabase down, otherwise silent) file a `prod-smoke-backend-down` issue and push. `P agent-log close --queue` still copies those verdicts into the agent log
when someone runs it; `review` itself never calls it.


Relocation note: “Schema changes” is now in [the schema guide](schema.md#schema-changes--order-of-operations).
