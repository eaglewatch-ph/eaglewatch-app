## Active plans & follow-ups

Tracked in auto-memory (`MEMORY.md` index, `project_*` entries). Re-confirm
against current code before acting — snapshots decay.

### Storage claim hardening (#2197 #1856 #2253, 2026-11-17)

Plan: `docs/superpowers/plans/2026-11-17-storage-claim-hardening.md`. Migration `20261215100000_storage_claim_hardening` (four storage-claim functions restated, no table or grant change) awaits the owner's production go for that migration; the new TypeScript works with the old and the new functions (cron results gain `max_claim_ms` and, while switched off, `stale_pending`; both ON sweeps settle gone-object stale claims first).
- Follow-ups: writer barrier `enforce_storage_ref_not_retired` should also look up the PARTNER name (and `enforce_soundoff_retention_marker` likely needs the same change).
- Follow-ups: `selfie_retention_mark` stamping UPDATEs call `storage_ref_candidates` per sound-off row (about 1.4 s on `guard_soundoffs`); the same pre-filter applies.
- Follow-ups: a size-less thumbnail row blocks its original with no repair path (watch the cron's `skipped` count and production's count of `photos` rows without `metadata.size`).
- Follow-ups: `get_orphan_storage_paths` pre-filter; pairs blocked by a young thumbnail stay at the head of its 5,000 list for up to 8 days.

### UIR → McDo form auto-send (#1901, in review; 2026-11-13)

Plan: `docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md` (r3 + Task 17), spec
`docs/superpowers/specs/2026-11-12-uir-mcdo-autosend-design.md`. Draft PR #1901, branch
`agent-uir-mcdo-autosend`; not merged. Runbooks: `docs/agent-guide/mcdo-form-sender.md`.

- Every approved, non-deleted McDo UIR gets one sending record and is sent once into McDo's Microsoft Form (new lane at
  any hour, backlog oldest-first in the 07:00–21:00 PHT window), or is visibly held or skipped. Both switches ship OFF.
  Cron `mcdo-form-send` runs every minute; the approve step now records McDo status and type and kicks the prep.
- Five migrations, each needing the owner's own go AFTER review and BEFORE the code that needs them merges:
  `20261119100000` … `20261119100400` (order in the runbook). `MCDO_FORM_URL` goes in Vercel Production only.
- Switch-on is the owner's call and follows the runbook: raise the AI cap to $400, both API keys in Production, approve
  McDo's form definition, import and confirm the workbook, delete the test responses, ask about the McDo heads-up, new
  lane first, backlog after, day-2 Continue.
- Rollback: switches off; never drop tables, attempts or receipts.
- Follow-ups (not in this PR): the test-form proof run and the `ai_unavailable` / `send_failing` / `stalled` email
  check are owner-side steps; the separate owner items in spec §10.

### Storage test controls and the storage follow-up numbers (#2193, 2026-11-17)

- Tests only: the six storage sql-arms specs (`20261019121500` … `20261019122200`) gain the 56 remaining negative controls
  of #2193 (arms 194 → 497). No migration changed and no real hole was found. A rule that another rule makes redundant
  cannot be controlled; each one carries a dated header note in its spec (`#2193 item n: not controlled because …`).
- Storage claim hardening, PR #2295, merged on 2026-11-17 and its migration `20261215100000_storage_claim_hardening` is live
  on production since 2026-11-17 10:10Z. The "Storage claim hardening" entry on main still says that migration awaits the
  owner's production go; that wording is out of date since the production apply, and the storage follow-up PR corrects
  that entry in place.
- The follow-ups of #2295 are tracked as issues: #2296 (the writer barrier also looks up the partner name), #2297
  (`selfie_retention_mark` pre-filter), #2298 (`get_orphan_storage_paths`: pairs waiting for a young thumbnail), #2299
  (size-less thumbnail rows: alert and repair path), #2303 (stop removals when the stale-settlement pass cap is reached).

### Auto-close follow-ups, PR 2b: no payroll hold, honest holds, "close automatically?" question (2026-11-13)

Plan: `docs/superpowers/plans/2026-11-11-auto-close-followups.md` (PR 2b of 2a/2b). Branch `agent/auto-close-2b`.

- The payroll-period hold (`period_open` / `period_unknown`) is gone; stores close 3 days after their last day. `reactivated_after` now
  means a real reopening (terminated to active); an INSERT history row after the last day is the new `created_after` hold; an admin's "No"
  on the last temporary line is the new `keep_open_requested` hold. SA wording: "kept open by an admin", never a name.
- Temporary IDOF lines that are the store's last ask "Close this store automatically when this line ends?". Enforced in the database: IDOF
  create / update / delete go through the service-role RPCs `save_idof_entry` / `delete_idof_entry` (detachment-row lock first, the
  closer's order); the bypass guard trigger `idof_entries_auto_close_guard` is the separate migration `20261122100300`.
  Duplicate is now an unsaved prefilled create form (`/idofs/new?duplicate=<id>`).
- Each nightly run is saved (`detachment_auto_close_runs`); the Anomalies drill page shows "Last night: N closed, M held".
- SA refusal wording for a closed store, the fail-closed guard self-file check (issue 1950) and the neighbour-aware served-on gate (issue 1951)
  for admin type changes and deletes. The SA "Manhours ended" card links McDonalds / Planet Sports stores to their Manpower row.
- **Migrations, owner's go each, dry run first:** `20261122100000` (B1) + `20261122100100` (B2) + `20261122100200` (runs table) BEFORE
  the 2b code merges; `20261122100300` (B3 guard) on its OWN go AFTER the 2b deploy is live (old code writes qualifying lines from
  the session and the trigger would refuse them). Rollback order: set `detachment_auto_close_enabled` false, drop the B3 trigger, revert
  the code; B1/B2 stay.

### Auto-close follow-ups, PR 2a: closed stores stay in historical reports (2026-11-12)

Plan: `docs/superpowers/plans/2026-11-11-auto-close-followups.md` (PR 2a of 2a/2b). Branch `agent/auto-close-followups`.

- DAR, DMC/DTR, sound-off history, the allowance review, prescribed hours and the single-post recon views no longer drop a
  store that auto-closed: they ask whether it was served on that date or in that period (`detachment_served_on` /
  `detachment_status_on` in SQL, `lib/detachments/served-on.ts` in TypeScript, one shared parity table). Active stores,
  and "today" views, behave as before. Days after a closed store's last day are muted in the DTR pivot.
- DMC roster adds (`addGuardToDmc`, `addFreeTextGuardToDmc`) refuse a period the store did not serve; corrections inside
  served periods stay open. The SA home page gains a read-only "Manhours ended" card.
- One migration (`20261121100000_historical_served_stores.sql`) needs the owner's own go before it reaches production.
  PR 2b (below) removed the `period_open` / `period_unknown` auto-close hold.

### Deployment Statistics correctness (3 PRs; 2026-11-10)

Plan: `docs/brainstorms/2026-11-10-stats-correctness-plan.md` (rev 4).

- α #1779 (stats read admin-only, migration A) and β #1781 (headline numbers
  say "awaiting", TypeScript only) are in the merge queue. γ is branch
  `agent/stats-correctness`: import windows end on the sheet's export day,
  the runner refreshes 120 days after an import, the cron's loan returns count
  as filed.
- γ ships TWO migrations that each need the owner's own go: B
  `20261111100100_stats_import_windows_loans.sql` (windows, setter, lock,
  loan returns) and C `20261111100200_stats_import_history.sql` (records the
  export day of the two lagged imports, runs 3 and 4, and recomputes
  history). Deploy order: code (tolerant of the old schema) → merge →
  production deploy Ready → B (dry run: referrer grep, v1 vs v2 equality) →
  C (dry run: `matched 2 of 2`) → the next import is the first with an export
  day and a refresh. Rollback: `docs/runbooks/2026-11-11-stats-import-windows-rollback.sql`
  for B; C is `covered_through = NULL` for runs 3 and 4, then a recompute.
- Follow-ups: PR 5 must inherit the list in the plan (section "PR 5 must inherit");
  PR 4b files the app's "Return now" atomically (`returned_by`, then §1e (d)
  widens) — until then it stays counted as unfiled. An event edited beyond the
  120-day cron horizon is still not refreshed (pre-existing).

### Deployment Statistics PR 5a: monthly PDF + shared headlines (2026-11-11)

Plan: `docs/brainstorms/2026-11-11-stats-weekly-digest-monthly-pdf-pr5-plan.md` (rev 6). Branch `agent/stats-monthly-pdf`.

- Admins get a "Download monthly PDF" button on the Overview tab
  (`statistics/monthly-pdf?month=YYYY-MM`, admin tier only, 403 otherwise). One
  builder (`lib/deployment-stats/headlines.ts`) feeds the Overview tiles and the PDF
  (PR 5b's email will use it too); the report model is `lib/deployment-stats/monthly-report.ts`
  and `renderMonthlyReportPdf` (`lib/dashboard/export/pdf/DeploymentStatsMonthlyPdf.tsx`)
  is what 5b attaches to the first-Monday email. Every statistics tab also shows the
  "Last roster import" strip.
- The three "status changes without a movement" rows in the PDF carry a † and a footnote
  (guards set back on duty with "Return now" are not filed as movements yet). **PR 4b
  removes the † footnote** (`UNFILED_ROW_IDS` / `RETURN_NOW_FOOTNOTE` in
  `monthly-report.ts`) once "Return now" files a movement.
- Next: PR 5b (weekly digest email, department digests, Past digests page; migration, owner go).

### Deployment Statistics PR 5b: weekly digest email + department digests (2026-11-11)

Plan: same file (rev 6; 5c folded in). Branch `agent/stats-weekly-digest-email`. Migration
`20261114120000_stats_weekly_digest.sql` needs the owner's own go AFTER the code merges (the code
tolerates the missing tables: `schema_missing` / empty states).

- Monday cron `deployment-stats-weekly-digest` (08:00 + 12:00 PHT) emails super admins the owner
  digest and each department manager their department's digest. Every copy is frozen per week ×
  scope (`deployment_stat_digest_weeks`) and claimed per recipient (`deployment_stat_digest_sends`,
  Resend idempotency key), so two runs send one email. The first Monday of a month attaches last
  month's PDF (one decision per week in `deployment_stat_digest_attachments`, failure included).
- Both kinds are optional: Settings toggles + personal opt-out (`optional_notification_kinds()` is
  replaced by this migration and must stay its newest definer).
- New page `statistics/digests`: Past digests (the stored copies), a preview of the next digest,
  and "Email me last week's digest now". The monthly PDF gains per-department versions (`?dept=`)
  and "Email me this PDF".
- Rollback: switch both registry kinds off in Settings; full backout per the migration header.
- Follow-ups: per-kind audience narrowing for the Settings toggles (today every admin-tier user sees
  both toggles); PR 4b removes the PDF's † footnote.

### Movements: atomic filing (#1623, PR 4; 2026-11-06)

Plan: `docs/brainstorms/2026-11-05-pr4-atomic-submit-plan.md` (rev 2.7).

- Filed: #1709 (optional hand-check of 17 May–June movements whose status
  flip never happened), #1710 (roster import: lock matched guards before the
  snapshot), #1711 (durable operation key for a re-filed movement), #1712
  (AWOL notice bookkeeping in one all-or-nothing step), #1713 (bulk undo
  locks the guard before the movement).
- PR 4b (plan `docs/brainstorms/2026-11-11-stats-pr4b-relief-return-plan.md`, migrations A-E `20261118120000..120400`, built 2026-11-12, owner go per migration, E follows B): the DAR relief form files the loan and its coverage row in one all-or-nothing step (`gm_file_relief_coverage`; "already recorded" needs a live loan of the same home AND the same borrowing destination); Borrowed Guards "Return now" follows one return rule and records who pressed it (`returned_by`, now write-once and self-only for signed-in roles); the nightly auto-return uses the same rule and raises an admin notice; Return now is "filed" in the statistics and the Loans started / Loans returned figures reach the digest and the PDF; bulk undo and bulk apply both lock the guards in id order, closing issue #1713; the relief coverage policies use the admin tier.
  Residue: runtime lock interleavings are unproven (text tripwires only; bulk apply and bulk undo are now both id-ordered, other writers are not analysed); no backfill of past unfiled Return-now flips (production had one loan ever, 2026-06-03, returned by the old two-step button; covered by the June dagger footnote, nothing to repair); loan figures older than 120 days only change when recomputed. Follow-ups: #1906 (loans by detachment), #1907 ("Review placement" shortcut, never auto-move-home), #1908 (exact audit link). Dropped by the owner: open-loan net tile, close-the-older-loan action, loan ancestry.
- Not filed, suggestions only: the audit triggers stamping
  `clock_timestamp()` for every writer (plan §3c explains why only the import
  does today); the Assignment Order control number is a count+1 in
  TypeScript, so concurrent filings can collide; a revert payload to
  `gm_commit_transition` carries no expected status or detachment, so a
  cancel or return restores the prior values unchecked; `bulk_apply_guard_movement`
  and the roster import's out-movement dedupe still count cancelled and
  withdrawn rows (the duplicate check ignores them since T24).
- Roster import (#1828, PR 4b Task 14): the wrong-person guard now simulates the chunks, so a row whose previous code belongs to a holder the SAME sheet creates or re-codes is dropped and listed (`prev_code_sheet`, dry run too); `--apply` also re-reads the employees before each later chunk and re-checks it.
