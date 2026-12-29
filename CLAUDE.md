# CLAUDE.md

## What this is

`eaglewatch` is a Next.js 16 (App Router, Turbopack) + Supabase app for
Eagle Watch security operations. Three primary user surfaces:

Guard reporting, SA review, and admin/supervisor operations.
Locale: en-PH, Asia/Manila, PHP currency. Full introduction ↗i

Read linked rules before non-trivial work; write details in `docs/agent-guide/`.

## Public repo rules

This tree is published. `docs/` is an allowlist enforced by `npm run lint:pii` (machine files a script, test or workflow reads, plus `docs/agent-guide/` + `docs/guides/`). Plans, specs, ship reports, audits, investigation SQL, incident narratives, payroll disputes and prod data pulls never go in it (private archive or `~/claude-notes`). No real personal data anywhere: synthetic fixtures only. A new binary (image, font, PDF, sheet) needs a sha256 entry in `scripts/lib/public-asset-allowlist.json` (`npm run lint:pii:hashes`). Commits here use the owner's GitHub noreply identity.

## Architecture invariants

### 1. Guard and SA domains

- Keep guard/SA tables distinct; check columns on empty SELECTs; never select `status` from `guard_soundoffs`. ↗a1

### 2. DTR source of truth

- Fix DTR through soundoffs; use `editDtrEntry` only without a soundoff; amend DAR at DAR-owned dates, never write hours directly. ↗a2

### 3. IDOF headcount

- Use `authorizedGdsForDate`; permanent IDOF rows decide (`idofCoversStore`, per store; DAR also before its first one starts), else saved `ds_count`/`ns_count` (from `start_date`) plus the live temporary delta via `countLedgerForStore`. ↗a3

### 4. Inspection detachment FK

- Embed `detachments(name)`, never `stores(name)`, for `sa_inspections_sp.store_id`. ↗a4

### 5. PHT datetime

- Use `lib/datetime/` helpers; store typed PHT via `phtLocalToIso`, edit via `isoToPhtLocal`, range via `phtDayBoundsUtc`. ↗a5
- Anchor date-only keys at noon UTC; shift days/months/years with PHT helpers, never parsed-day `setUTC*` math. ↗a5
- Use `todayPHT`/`useToday` for today, never UTC ISO slices or runtime-local date getters. ↗a5
- Share `getRequestNow`/`getRequestTodayPHT` across server renders; require a `today` parameter in client-shared loaders. ↗a5
- Format with Asia/Manila; join date+time via `formatPhtDateTime`, never raw locale joins, Date coercion or date libraries. ↗a5
- Render dates/times with `PhtDateTime`, `PhtDate`, `PhtTime`; use explicit, reasoned opt-outs only. ↗a5
- Never read the clock in client render/hooks or imported defaults/fallbacks; pass server time as required props/parameters. ↗a5

### 6. Supabase client separation

- Use browser `client.ts`, cookie-based `server.ts`, service-role `admin.ts`; never ship admin imports to the browser. ↗a6

### 7. Action results

- Return `{ ok, data } | { error }`; keep errors actionable, never expose stacks, and rethrow `NEXT_REDIRECT`. ↗a7

### 8. DMC scope and period locks

- Gate DMC: `requireSAScope`, intersect `getAccessibleDetachmentIds`, fail-closed `periodLockState`/`periodLockMessage` for non-admins. ↗a8

### 9. Operational pickers

- Use `EmployeePicker`/`DetachmentPicker` and status sets; never bespoke full-table pickers. ↗a9
- Use assignable/out sets per form; allow `activeOnly:false` only for master lists, navigation or accounting. ↗a9

### 10. Movement entry point

- Write movements through `submitMovement`; use `backout`/`resigned`/`dismissed` keys and canonical UI labels. ↗a10

### 11. Mirrored SA assignments

- Write `detachment_supervisors`, never mirrored `sa_store_assignments`; read orphan rows defensively. ↗a11

### 12. Guard Request state machine

- Change request status through `transitionStatus`; never change `employees.status` on approval: cron materializes on `start_date`. ↗a12
- Notify from the cron route; revert movement/status on cancellation; client panels call decision-support actions only. ↗a12

### 13. DAR coverage and status

- Use `isCovering` and `deriveStatus`, never raw coverage or reordered precedence; respect `is_dar_enabled`. ↗a13

### 14. Payroll periods

- Use `lib/payroll/periods.ts` and `start_date`/`end_date`, never raw dates/`cutoff_*`; retain seeded 2027+ B2 fallback. ↗a14

### 15. Biometrics to IAS

- Dedup scans before insert; build `IasRecordDraft` via `escalate-to-ias.ts` and existing IAS flow, never direct IAS INSERTs. ↗a15

### 16. Canonical guard codes

- Match `guard_code` → `previous_guard_codes` → `full_name`; never auto-update DB codes from external sources. ↗a16

### 17. Admin RBAC

- Use `getAdminAccess`/RBAC gates, never raw restrictions queries; preserve layout gates when moving pages. ↗a17
- Restrict column updates via JWT-role BEFORE UPDATE triggers; INVOKER guards use `current_user`, DEFINER guards JWT claims. ↗a17

### 18. Retired roles

- Keep retired roles in `UserRole`, all role maps and `withPreservedRbacRoles`; retain admin injection while legacy RLS needs it. ↗a18
- Use `isAdminRole` in app code; gate policies/functions with `(SELECT public.is_admin_tier())`, never `ARRAY['admin']`. ↗a18
- Use `has_admin_tier_role(roles)` for explicit actors; regenerate the policy snapshot after policy changes. ↗h10

## Agent pipeline

- Use `review` for code changes unless the user opts out; show verify evidence and screenshots for UI changes. ↗w
- Never push to main or force-push; only the owner merges: chat “merge” (`P merge --owner-go`) or their own `npm run merge`. ↗w
- Never use production data, keys or URLs or run prod-writing scripts as an agent; a production migration goes live only on the owner's go: their "merge" where auto-apply is on, else an explicit go for that migration (skill `eaglewatch-db-changes`). ↗w
- Stop migration/auth/RLS/permissions/secrets/env/pipeline/major-dependency/sensitive-data PRs for owner merge. ↗w
- Include project hard stops; require CI + owner's chat “merge” for the exact head; never request approval labels. Before handing the owner a merge command run `npm run merge-hold -- <pr>`. ↗w
- Respect `awaiting-review`/`pipeline-blocked`; only the owner removes `needs-human`. ↗w
- Reset only dedicated `eaglewatch-pipeline` Supabase; never reset shared `e2e-ci`; use synthetic data only. ↗w
- No hook checks at turn end: run `node scripts/verify.mjs --quick` before a push; CI coverage is path/label-based. ↗w
- Leave prod smoke to GitHub Actions (per deploy + daily); `review` does no prod watch (after a merge it only applies the PR's migrations); never roll back. ↗sm
- No draft event starts E2E; `review` labels high-risk PRs `run-e2e` just before marking them ready. ↗w

## Common commands

```sh
npm run test:run
npm run typecheck
npm run lint:hooks
npm run lint:claude-md
npm run lint:claude-md-size
node scripts/verify.mjs --quick # full: omit --quick
```

- Keep typecheck clean (build ignores errors); register CI guards in expected-checks; keep PRs draft while iterating. ↗c
- Run tsc/eslint/build/full vitest via npm scripts: they share a machine-wide queue; bare `npx tsc` skips it. ↗c
- On new worktrees/main pulls run `npm install` (never symlink node_modules) and `npm run env:local` (local stack only); never copy foundation's live `.env.local`. ↗c
- Pass plain data/string keys across RSC boundaries, never functions; verify new boundaries with build and a two-tab preview walk. ↗c

## Conventions

- Use strict TS (`any` only at Supabase boundary), Server Components by default, Server Actions for writes. ↗cv
- Name routes kebab-case, DB columns snake_case, TS camelCase, types/components PascalCase; add no compatibility shims. ↗cv
- Avoid tests for completeness; test touched pure helpers when useful. ↗cv
- Never hand-edit/add ESLint suppressions; fix deps or reasoned inline opt-out, then prune fixed suppressions. ↗cv
- Name worktrees by feature in kebab-case, reuse the slug across PRs, confirm after brainstorming and register it. ↗cv
- Account for connected domains and follow global collaboration/gap-closing guidance. ↗u
- Keep HTML self-contained and date/slug/kind named (no CDN/JS or root files), never committed here: private archive or `~/claude-notes`. ↗ht

## Hard rules

- Use safe-storage/IDB wrappers or try/catch for all four storage APIs; never make essential behavior depend on storage. ↗h11
- Mount the non-dismissible blocked-storage banner at every sign-in/offline entry; never use storage in its reporting/dedupe. ↗h11
- Check DB availability before queue capacity; distinguish unavailable/full and use `offlineSaveErrorMessage` in fallback forms. ↗h11
- Verify user messages at call sites; dedupe storage warnings per page load, never per session. ↗h11
- Admit per-user offline data only via `useSessionOwner`/`localSessionUser`/admitted readers; call `beforeSignOut` at sign-out entries; allowlist account-swap callers. ↗h11
- Never send 100+ UUIDs in `.in`/`.or`; use RPCs or chunks, preferring `selectAllInChunks` when counts matter. ↗h12
- Authorize every server export; pair role and calling-page section gates on classified writes; login/section-only is insufficient. ↗h13
- Let authorization denials throw; do not widen `Promise<void>` actions to return them. ↗h13
- Log constant messages plus structured allowlisted IDs/enums and Error objects; never personal/free text or `.message`. ↗h14
- Allowlist new log ID keys; use `logSlug` for labels, never trust shape checks to exclude personal data. ↗h14
- Keep real personal data and sheets/PDFs/exports out of git; use synthetic fixtures and untracked reports. ↗h15
- Read staffing per pool via `getCoverageForDetachments`/`readSnapshotAtom`; sub-detachments get no verdict; keep SQL/TS parity. ↗h16
- Page only with unique ordering; pass the real PK tiebreak when no `id` exists. ↗h17
- Use `fetchAllRows`/RPC for reads exceeding 1,000 rows; cross-check cohort/facet counts against SQL, never trust `.limit`. ↗h18
- Inspect Supabase `.error`, including fire-and-forget writes; use `Promise.resolve` before `.catch` on query builders. ↗h19
- Catch rejecting server actions in pollers with `startBackoffPoll`, never handwritten `setInterval`. ↗h19
- Give upserts SELECT plus INSERT policies; prefer insert/tolerate `23505` for insert-own; never rely on admin-only smoke. ↗h20
- Batch heavy-page revalidation at the end; never pair it with refresh or wrap write+refresh in one transition; use row busy state. ↗h21
- A push after an awaited action still owes a revalidate: without one, Back shows pre-action data (Next 16). ↗h21
- Write client-only URL params shallow, server-read params via navigation; paint writes from action results before refresh. ↗h22
- Project every stats payload on the server, including identity projections; never rely on hidden cards or `as CiStatsResult`. ↗h23
- Disambiguate multi-FK embeds with `detachments!detachment_id(name)` and `.maybeSingle()`, never bare embeds. ↗h26
- Grant tables/sequences minimally; prefer IDENTITY; document intentionally unreachable tables. ↗h27
- Grant function EXECUTE explicitly and REVOKE PUBLIC despite the born-closed trigger; replacements retain grants. ↗h28
- Keep session grants off relations admitting nobody and off sequences unless explicitly justified by asserted exceptions. ↗h29
- Keep replay/prod grant audits, bidirectional exception assertions; never run DDL self-tests on live DBs. ↗h29
- Give anon no public relation/column/PUBLIC-inherited privileges; never substitute policy-predicate heuristics. ↗h30
- Allow session roles only SELECT on views/matviews, regardless of updatability; use privilege allowlists. ↗h31
- Allow session roles only SELECT/INSERT/UPDATE/DELETE on tables; never GRANT ALL or excuse TRUNCATE with RLS. ↗h32
- Carry every function SET into replacements, including search_path/cache pins; benchmark custom and generic plans. ↗h33
- Use `ConfirmActionDialog`, never native confirm; tests await `dialog()`/`dialogBtn()`, not bare `getByRole`. ↗h34
- Show fixed retry text on caught failures, never exception text; add an `action.rejected` breadcrumb and one `useSafeRefresh` refresh, never bare `router.refresh()` (`lint:safe-refresh`). ↗h34
- Show a catch's text via `actionFailureText(e, …)` and re-read only when `!isSignedOutRejection(e)` (`lint:signed-out-catch`; opt out `// signed-out-ok: <reason>`). ↗h34
- E2e specs import `test`/`expect` from `e2e/fixtures/test.ts`, never `@playwright/test` (dup-window probe). ↗h35
- Publish a stable value from layout providers (registry or `lib/ui/value-store.ts`), never changing state: it duplicates streaming boundaries (issue 1452). ↗h37

## Where things live

- Call `logAuditEvent` on every cross-cutting write; consult the helper map. ↗p

## Schema changes

- Write a 14-digit migration file first; it reaches production only on the owner's go, never via `supabase db push`. ↗s
- Auto-apply on (`pipeline db-refs show`): the owner's "merge" is the go; once the PR shows merged, `review` applies its added files not yet live (any merge path: `schema.md`). Explicit go BEFORE the merge if the code breaks without the schema (or ship it in its own PR first) or auto-apply is off. Verify the effect read-only, never the ledger. ↗s
- Make prod-keyed repairs no-op off-prod before assertions; fix generators, not generated SQL, and keep replay green. ↗s

## Domain skills

- Consult relevant `eaglewatch-*` domain/process skills before non-trivial changes; distinguish the three manhour surfaces. ↗sk

## Active plans & follow-ups

- Track plans in auto-memory; recheck current code before acting; write detailed follow-ups in the guide. ↗st

## Where to read more

- [overview.md](docs/agent-guide/overview.md): Read for orientation.
- [architecture.md](docs/agent-guide/architecture.md): Read for domains, datetime, clients or RBAC.
- [hard-rules.md](docs/agent-guide/hard-rules.md): Read for storage, queries, actions, grants or UI.
- [workflow.md](docs/agent-guide/workflow.md): Read for verify, PRs, merges or smoke logs.
- [commands.md](docs/agent-guide/commands.md): Read for setup, CI, local e2e runs and RSC checks.
- [conventions.md](docs/agent-guide/conventions.md): Read for coding, HTML and skills.
- [design-system.md](docs/agent-guide/design-system.md): Read for any page or UI change.
- [where-things-live.md](docs/agent-guide/where-things-live.md): Read to locate shared helpers.
- [schema.md](docs/agent-guide/schema.md): Read before schema/repair work.
- [status-log.md](docs/agent-guide/status-log.md): Read/update when resuming plans or adding follow-ups.

Rule tags: `↗aN` = anchor `aN` in `docs/agent-guide/architecture.md`, `↗hN` = anchor `hN` in `docs/agent-guide/hard-rules.md`, `↗i` = `docs/agent-guide/overview.md#what-this-is`, `↗w` = `docs/agent-guide/workflow.md#agent-pipeline-global-review--verify-skills`, `↗sm` = `docs/agent-guide/workflow.md#production-smoke-github-actions-not-the-session`, `↗c` = `docs/agent-guide/commands.md#common-commands`, `↗cv` = `docs/agent-guide/conventions.md#conventions`, `↗u` = `docs/agent-guide/conventions.md#working-with-this-user`, `↗ht` = `docs/agent-guide/conventions.md#html-deliverables`, `↗p` = `docs/agent-guide/where-things-live.md#where-things-live`, `↗s` = `docs/agent-guide/schema.md#schema-changes--order-of-operations`, `↗sk` = `docs/agent-guide/conventions.md#domain-skills`, `↗st` = `docs/agent-guide/status-log.md#active-plans--follow-ups`.
