# What CI actually enforces

**This file is the answer to "is X covered by CI?"** It exists because that
question had no single answer, and the gap that created was real: `npm test` ran
**nowhere** in CI for months. Nothing was misconfigured — there was simply no
place where the absence of a check could show up. A broken unit test rode from
#826 → #830 → #831 with every PR green.

Two things follow from that, and they are the whole point of this directory:

1. **A guard that did not run is not a guard that passed.** Most workflows here
   are `paths:`-filtered (the exceptions are the always-on ones in the table
   below), so a PR with no red X has two very different meanings.
2. **Only the always-on checks can block a merge on their own.** Branch
   protection on `main` is live (since 2026-10-09, GitHub Pro) with
   `enforce_admins`, so it binds the owner too. It REQUIRES five checks:
   `Static guards`, `Typecheck + Vitest`, `Test integrity`, `Hard-stop scan`
   and Vercel's `Vercel` deployment status. Until then the repo was private on
   the Free plan and every workflow here was *advisory* at the GitHub level.

   A required check behind a `paths:` filter never reports on a PR outside the
   filter, and GitHub waits on "Expected — waiting for status to be reported"
   forever — so **the four required workflows have no `pull_request.paths`** and
   always report. The cost lever the filter was is now a *step-level* skip
   (`Typecheck + Vitest`, docs-only PRs only — the jobs still run and report
   success; see the table). Every path-filtered workflow stays *advisory* at the
   GitHub level, so `npm run merge` stays as the second layer: it knows what
   each PR was obliged to report and refuses on a missing one, which branch
   protection alone cannot tell apart from "not required".

---

## The enforced set

`scripts/lib/expected-checks.mjs` is the machine-readable version of this table —
it is the source of truth, and this table is prose about it. It maps changed
files → the checks that PR is **obliged** to report.

Each registration says *when* it is obliged in one of two ways (see the header of
`expected-checks.mjs`): a **`paths`** list copied from the workflow's
`on.pull_request.paths`; or **`when: 'always'`** (every PR, the workflow has no
filter). A `when: 'always'` registration may add **`skipsDocsOnly: true`**: the
workflow's *steps* skip themselves on a docs-only PR but its job still reports
success, so the obligation is unchanged. (There used to be a third kind,
`when: 'not-docs-only'`, for a whole job that skipped and reported `skipping`; it
was removed 2026-10-07.) `npm run lint:checks` keeps the workflow and the
registration agreeing (Directions 7 and 8 below).

| Check name (= the job's `name:`, or the status context) | Workflow | Runs when the PR touches | Catches |
|---|---|---|---|
| `Static guards` | `static-guards.yml` | **EVERY PR** (`when: 'always'`, since 2026-10-06 — it used to be `app/` `components/` `lib/` `hooks/` `types/` `scripts/` `supabase/migrations/` `vercel.json` `.github/workflows/**` `CLAUDE.md` `package.json`; a required check cannot be path-filtered). Costs a docs-only PR ~20s. On `main` it runs **nightly** (03:17 Manila) plus `workflow_dispatch`, no longer on every push (2026-10-09: ~280 billed min/month re-checking what the PR's own run had just passed; a guard break that reaches main around the PR run is caught the next night). The broken-main tripwire and its clear step fire for the nightly or a dispatch **on `main`** only | grep-grade guards — timezone hydration, **naive day bounds** (a PHT date glued to a zone-less `T00:00:00`/`T23:59:59` suffix reads as UTC midnight = 08:00 PHT, so the "day" drops its first 8h; the 75 legacy sites of 2026-09-08 were swept to zero by #1229, so the per-file baseline in `scripts/lib/naive-day-bounds-baseline.mjs` is now EMPTY and any hit is red; a deliberate site opts out in place with `// day-bounds-ok: <reason>` (reason mandatory); a `-08:00` offset is always red), **date math** (`lint:date-math`: no `.setUTCDate(`/`.setUTCMonth(`/`.setUTCFullYear(` in `app/` `components/` `lib/` `hooks/` outside `lib/datetime/` and tests — on an impossible day like 2026-02-30 V8 rolls into the next month but JavaScriptCore, i.e. every iPhone, throws `RangeError`; `addDaysPHT`/`addMonthsPHT`/`addYearsPHT`/`eachDayPHT`/`mondayOfWeekPHT` give V8's answer on every engine; NO baseline; `// date-math-ok: <reason>` opts out, reason mandatory; anti-blindness: a ≥3,200 scanned-file floor and a planted fixture with decoys), **clock render** (`lint:clock-render`: four rules, NO baseline — R1 blocks a useState/useMemo/useRef/useReducer initializer in a `'use client'` file that reads `Date.now()`, zero-arg `new Date()`, `todayPHT()` or zero-arg `phtNowLocal()`, direct or inside a lazy `() => …`, multi-line included — React hydration #418 (Sentry EWIAPP-28), and for the four guard-request forms' `date_submitted` default, a correctness bug even where the form never SSRs: a guard's phone clock can be skewed; R2 blocks a parameter default that reads the clock in a module reachable — directly or transitively, via a real import-graph traversal that treats a wholly type-only import and a `'use server'` actions file as NOT edges (Next strips both from the client bundle) — from a `'use client'` file, the shape `lib/datetime/pht.ts`'s `phtNowLocal`/`formatPhtRelative` had before PR #1236's hydration sweep fixed ~45 sites by threading a server value down instead; R2b blocks the same fallback spelled in the BODY (`opts.now ?? Date.now()`, `||`, `??=`/`||=`) in a client-reachable module — a clock read inside a comparison (`!valid || Date.now() - t > ttl`) is not a fallback and is skipped; R3 blocks a clock-seeded local (`const today = new Date()…`, copies followed to a fixpoint) passed to a hook seed in a `'use client'` file — useState/useRef (typed or not), useReducer's initial arg / init function, a useMemo factory — MovementPanel's pre-#1245 shape; `// clock-render-ok: <reason>` opts out, reason mandatory), **request now** (`lint:request-now`: a server `page.tsx`/`layout.tsx` under `app/` may not read the clock itself — zero-arg `Date.now()`, `new Date()`, `todayPHT()` — but goes through `getRequestNow()`/`getRequestTodayPHT()` (`lib/datetime/request-now.ts`, React `cache()`'d), so the layout, the page and every streamed Suspense section of one render share one instant instead of straddling PHT midnight; all 172 files / 247 reads moved onto it when it landed; it also covers the server RENDER GRAPH — every module a server page/layout reaches by static import, stopping at `'use client'` files and following `'use server'` ones (a server component can await their exports mid-render — the `lib/dashboard/actions/*` card loaders) — where a zero-arg `todayPHT()` must be `getRequestTodayPHT()`, or a required `today` parameter when a client file can reach the module too (133 reads moved; `Date.now()`/`new Date()` stay legal there for TTLs, durations and write stamps); NO baseline; `// request-now-ok: <reason>` opts out, reason mandatory; anti-blindness: a ≥300 scanned-file floor, a render-graph size floor and positive controls), **log args** (`lint:log-args`: the first argument of a server `console.error`/`console.warn` must be a constant string — no `${…}` template, no `+` concatenation, no bare `console.error(err)`; values go in a structured object whose keys are in `PARAMETER_KEY_ALLOW_LIST` (`lib/monitoring/scrub-log.ts`), because Sentry Logs keeps a 160-char window of the message and nothing can scrub a name out of it; `'use client'` files skipped; NO baseline; `// log-args-ok: <reason>` opts out, reason mandatory; rules L1 `${…}` template / L2 `+` concatenation / L3 non-literal first arg / L4 a `%s`-style placeholder / L5 a positional string, `.message` or id arg after the message; anti-blindness: planted fixtures, a ≥550 call floor and a per-file check that the tokenizer reached every regex hit), **CSV injection** (`lint:csv`: every CSV goes through `escapeCsvCell` in `lib/csv.ts`; rule A a hand-rolled quote-doubling escaper, rule B a file that emits CSV and builds rows with `.join(',')` but imports none of the shared escapers; tests, e2e and `// csv-ok: <reason>` lines exempt), **employee cohort filter** (`lint:employee-cohort`: view references require `applyCohortFilter` in the same file; real `// cohort-ok: <reason>` comments opt out; tracked app/components/lib TS/TSX, excluding tests), cron registry, migration versions, migration replay, view invoker, **SECURITY DEFINER function grants** (a new definer fn must REVOKE EXECUTE from PUBLIC by name in the migration that creates it — an anon-only revoke closes nothing), **new-table GRANTs** (since `20260907140000` a new table/sequence is born closed, so the creating migration must grant on it or opt out in place with `-- table-grant-ok:`; `serial` needs its sequence granted too, `IDENTITY` does not), **trigger-RLS writes** (a SECURITY INVOKER trigger fn writing an RLS table with no write policy — the write matches zero rows with NO error; `awol_auto_offramp` no-opped for 3 months that way, PR #1003, and every cron path was immune because service_role bypasses RLS), **plan-cache pins** (a `CREATE OR REPLACE FUNCTION` may not drop a function-level `SET` an earlier migration put on a plan-cache-pinned function — a replace REPLACES the whole `proconfig` array rather than merging, so restating a pinned body silently unpins it; measured on prod, `uir_stats` 1,567 ms → 16,094 ms on the sixth call of a pooled connection and `ci_stats` 421 ms → 6,485 ms forced, with no error and no wrong answer — `search_path` is covered too, and the scan set is REPLAYED out of the migration history rather than listed), wide-scope `.in()`, realtime channel topics (folded in from the standalone `realtime-channel-guard.yml`, 2026-08 — its ~30s job billed a rounded-up minute per push), **shell tap targets** (44px `TAP`/`TAP_ICON`/`TAP_SELECT_*`/`TAP_SLOP_*` on shell chrome + the guard/SA portals + the shared pickers, file allowlist, `tap-ok:` or `data-tap-ok="…"` opt-out — see also `tap-target-smoke.yml` below, which measures the rendered result), **CLAUDE.md rulebook** (checks both the summary and `docs/agent-guide/`: contiguous invariants, back-references, scripts/workflows/helper paths, plus summary links to full-rule anchors), **CLAUDE.md byte budget** (`lint:claude-md-size`: at most 18,000 bytes; both guards also run in local verify and pre-push), **statistics key map** (the tiered statistics load asks `uir_stats(p)` for a NAMED SUBSET of its top-level keys, so `lib/uir-stats/keys.ts` is the contract between the SQL and the page — and one TypeScript cannot hold up, because the store hands a section's cards the merged object typed as a COMPLETE result: a card reading a key its section forgot to list gets `undefined` from an object the type system says is fully populated, nothing fails to compile and the card renders empty. Four arms: the migration's own `v_known` list must equal `UIR_RESULT_KEYS`; every key must be reachable from something that asks for it; every card rendered inside a `<TieredSection>` must read only keys that section lists; anything read off `previous` must be in the compare-key set. It found two real gaps on its first run — `PeriodChart` reading `series_type` in a section that did not list it, and the pipeline sparklines reading `series_status` — and one FALSE red, from an `SaRow` field sharing a key name), **shallow URL params** (`useUrlParams().writeParams` navigates by default and takes `{ shallow: true }` to write the URL through the History API instead; which is right depends on ONE thing — does a Server Component on the route read those params? A `{ shallow: true }` write of a param `page.tsx` DOES read is the blocking direction: the address bar moves, the server never re-renders, and the page shows data that disagrees with its own URL. The reverse — navigating for a param nothing on the route reads — is the defect this came from: `?view=` on both statistics dashboards went through `router.push` on a `force-dynamic` page, so the URL only moved once the flight payload landed and under CI load never arrived within 20s while the panel had already rendered from local state (`e2e/uir-stats.spec.ts:43`, red on every nightly 2026-09-07..09; the CI Statistics sibling had it too with no test watching). That direction prints ADVISORY, not red, because a shared component's route is guessed from the nearest ancestor `page.tsx` and only ~a quarter of the 114 call sites can be judged at all — the rest are reported UNRESOLVED rather than skipped. Anti-blindness is `KNOWN_ROUTES`, which re-derives both stats routes by name every run and fails if `from`/`to`/`client` stop coming back as server-read or `view` starts to), **viewer-projection boundary** (every server→client statistics serialization must apply the admin-only redaction. `ci_stats()` returns delivery data to every viewer — `20260911130000` gates the delivery-EVENT half at the DB and nothing else — and every card that displays it self-gates, so the page looks correct while the data sits in the RSC payload of every SA and supervisor who opens it. That is what shipped: `getCiStatsAction` took `isAdmin` from its view gate and never used it, the page's deferred tier did the same, and the rows action returned `delivery_status`/`resent` unredacted — eleven days, past a fully green gate suite, while the export route and three components applied the rule correctly. Primary enforcement is a TYPE: a branded payload only `lib/ci-stats/viewer-projection.ts` can mint, so `Typecheck + Vitest` refuses an unprojected value at a boundary. This guard covers what a type cannot — a NEW file that reads `lib/ci-stats/query` and projects nothing (the scan set is DERIVED from that import, so it is covered the day it lands), a per-file count of redactable fetches vs projections, and a cast to the raw result type, which puts the optionality back to sleep the way `CiDetailPanel.tsx`'s `as CiStatsResult` did. Anti-blindness: the derivation must keep producing the three known boundary files, and every redacted field name must still resolve against `types.ts` / `csv-columns.ts` — a rename would otherwise leave the projection deleting nothing), **legacy-path routes** (`lint:legacy-paths`: blocks a new code reference to `/dashboard/admin/daily-reports` or `/dashboard/admin/clients/post-proposals` — both moved into the IDOF hub at `/dashboard/admin/clients/idof/*`. `next.config.ts` keeps permanent redirects for already-sent emails and bookmarks only; a stale `revalidatePath()`/`redirect()` to the old path fails SILENTLY, with no error and a stale page. Scans app/components/lib/scripts/e2e/__tests__ plus middleware.ts/instrumentation(-client).ts/sentry.*.config.ts when present; `next.config.ts` itself is allowed since it is the redirect source of truth. `legacy-path-ok: <why>` opts out in place, reason mandatory. Anti-blindness: a scanned-file floor plus a planted fixture that must report exactly 2, including one decoy route that must NOT match), **committed personal data** (`lint:pii`, `scripts/check-committed-pii.mjs`: personal data never enters the repo — Rule D: a tracked data file (xls xlsx xlsm xlsb ods csv tsv numbers parquet sqlite sqlite3 db mdb accdb pdf doc docx zip 7z rar) is red unless listed in `DATA_FILE_ALLOWLIST` with an honest reason; Rule P: a personal-data shape in any tracked text file — PH mobile numbers, SSS / PhilHealth / TIN / Pag-IBIG numbers, e-mail at a personal free-mail or McDonald's domain — is red unless it is obviously synthetic (a `0900…` phone, a repeated or ascending id, an e-mail whose local part ends in `+synthetic`), carries `pii-ok: <reason>` in a REAL comment on its line or the line above (a marker inside a string, template literal, docstring or code span does not count; the reason is mandatory), or sits in a json/csv/tsv file with a `FILE_RULE_ALLOWLIST` entry; NO baseline; findings print file:line and a masked shape, never a value; scans what `git ls-files` lists, so `git add` a new file first; anti-blindness: a planted-fixture self-test with exact counts (exit 2 on any difference) plus total and per-syntax scanned-file floors), **guide-sites** (`lint:guide-sites`: staff-guide text, `scripts/guides/**` and the e2e fixtures restating guide examples never name a real client site — a short denylist in `scripts/lib/guide-sites-matchers.mjs`, opt-out `real-site-ok: <reason>` in a real comment; anti-blindness: planted-fixture self-test with exact counts plus a scanned-file floor), expected-checks registry, **managed-runner policy** (`lint:runner-policy`: routed jobs keep the exact `vars.CI_RUNNER_<GROUP>` form and the permission ceiling, secret-bearing jobs stay on hosted labels — see Runners below; anti-blindness: a census of every routed and required-hosted job plus a planted fixture that must report exactly 4), **workflow expression contexts** (`lint:workflow-contexts`: an expression at a workflow- or job-level key (job `env:`, `if:`, `runs-on:`, `concurrency:`, `environment`, a reusable call's job-level `with:` / `secrets:`, `defaults.run`, `container` / `services`, `workflow_call` defaults and output values) uses only the contexts GitHub allows there, a step or job output never reads `jobs`, a step `if:` never `secrets`, matched case-insensitively and with or without a property access — e.g. no `runner.*` in a job-level `env:`, which makes GitHub reject the whole file; that kept queue-guards.yml from ever running until 2026-11-10; plus two more rules over the same expressions: the special functions `always` / `cancelled` / `success` / `failure` only in a job or step `if:` and `hashFiles` only in the step keys GitHub lists, and every `${{` closed by a `}}`; the checker is the shared vendored one (scripts/pipeline/workflow-contexts.mjs, rules in scripts/pipeline/lib/workflow-contexts.mjs, updated by `pipeline vendor`); anti-blindness: the planted fixture of exactly 6, one per kind of violation (contexts, a special function, an unclosed expression), is asserted by scripts/__tests__/workflow-contexts.test.ts through the CLI rather than on every run) |
| `Typecheck + Vitest` | `checks.yml` | **EVERY PR** (`when: 'always'` + `skipsDocsOnly: true`; it was `not-docs-only` 2026-10-06 → 10-07). The workflow has no `paths:` any more; the first steps of each `unit` leg (a `decide` *step*, not a separate job since 2026-10-07) classify the PR's files and every later step is skipped when they are all docs — the legs and the `Typecheck + Vitest` aggregator still report **success**, so a docs-only PR owes and gets a green `Typecheck + Vitest` in ~20s. **Docs-only = every changed file, and every rename's old name, is under `docs/` or ends in `.md` — EXCEPT `CLAUDE.md`**, which a Vitest test reads, so it is code here. An empty list, an API error or a list shorter than the PR's own file count is *not* docs-only: the suite runs. The rule is ONE function (`isDocsOnly` in `expected-checks.mjs`), reached from the workflow through `scripts/ci-docs-only.mjs` run from a sparse checkout of the **base** sha (`.base-classifier/`), never copied into shell. Every failure mode runs the suite, and the steps gate on `steps.decide.outputs.run != 'false'` (not `== 'true'`) so an output the step never wrote also runs it | **two concurrent Vitest shards (2026-11-03), tsc + lints on a third concurrent leg (2026-11-04), plus an aggregator; every step always runs.** The required check `Typecheck + Vitest` is the hosted `checks` *aggregator* job: it needs the `unit` matrix (ONE job, three legs named from `matrix.check`: `Typecheck + lints`, `Vitest (shard 1/2)` and `(shard 2/2)`, on `CI_RUNNER_CHECKS`), fails unless every leg succeeded and reports even when one is red (same pattern as `SQL arms` over `SQL arms (shard N/6)`; the legs are excused in `NON_GATING_JOBS`). It uses `always()` (like `SQL arms`), so the required check always reports and goes red for any failed, timed-out or cancelled shard; a run superseded by the concurrency group runs it red too (harmless for the old head), and the tripwire's `failure() && !cancelled()` keeps that from filing a false broken-main issue. `tsc --noEmit` and the seven lint/guard steps run on the **`Typecheck + lints` leg only** (20-min cap); each Vitest shard runs `vitest --shard=N/2` (30-min cap). The aggregator's two anchor steps are the merge gate's CI proofs (`.claude/pipeline.yml` `verify.ci_proof`, both on the `Typecheck + Vitest` job): `Every shard ran its unit tests` succeeds only when `scripts/ci-unit-shards-ran.mjs` finds every shard's `Run unit tests` completed/success, `Typecheck ran tsc --noEmit` only when it finds the `Typecheck + lints` leg's `tsc --noEmit` completed/success (each skipped on a docs-only PR, a quiet nightly or an API error: fail closed); both together let the nightly clear the broken-main issue. The proofs hang off the aggregator because the merge gate wants a job at the run's current attempt: after a partial "Re-run failed jobs" (#1621) a leg that passed is not re-run and keeps its old attempt, but the aggregator always re-runs, so its probe reads `jobs?filter=all` with its own `--attempt "$GITHUB_RUN_ATTEMPT"` and takes each leg's newest attempt (a newer failure overrides an older success). The shard count `/2` lives in four places (the `Vitest (shard N/2)` names and `shard` values in the matrix, `--shards`, `--shard=`) pinned together by a test. Why: contended runs hit 23–27 min against the 30-min cap; legs keep their own caps; cost = two extra runner boots (~1 Ubicloud minute each) + ~1 hosted minute. In the `Typecheck + lints` leg: `tsc --noEmit` — **the production build does not catch type errors**, `next.config.ts` sets `typescript.ignoreBuildErrors: true` — then **`npm run lint:hooks`** (ESLint with ONLY `react-hooks/rules-of-hooks` + `exhaustive-deps`; the build never runs ESLint either, `eslint.ignoreDuringBuilds: true`; the 26 pre-existing exhaustive-deps violations are bulk-suppressed in `eslint-suppressions.json`, so a new one fails and a fixed one fails until pruned with `--prune-suppressions`; added 2026-10-02), then **`npm run lint:datetime-join`** (the datetime-join lint: no one-call date+time `toLocale*String` / `Intl` join — Safari prints " at " where Node prints ", ", hydration #418; fix = `formatPhtDateTime`; since 2026-10-09 it runs `--strict`, so R7 — a bare `{formatPhtDateTime(…)}` / `{formatDatePHT(…)}` / `{formatTimestampDatePHT(…)}` / `{formatPhtTimeIso(…)}` JSX child that should be `<PhtDateTime>` / `<PhtDate>` / `<PhtTime>` — fails too), then **`npm run lint:native-confirm`** (the native-confirm guard: no browser `confirm()` / `window.confirm` in `app/` `components/` `hooks/` `lib/` — use `components/ConfirmActionDialog`; F6 replaced 76 sites. Parses each file with the TypeScript compiler API, so a component's own local `function confirm()` is NOT flagged while `window['confirm']`, `window.confirm ('x')` and `const { confirm } = window` are; anti-blindness: a self-test fixture and a ≥500 scanned-file floor; needs `npm ci`, which is why it is here and not in the dependency-free Static guards job), then **`npm run lint:bare-act`** (the bare-act guard, `scripts/check-bare-act.mjs`: a React `act(…)` in a test file or `__tests__/` helper must be awaited or returned — a synchronous act nobody awaits drops the rest of its queue when its flush reads a thenable, so a state update is never rendered (a proven flake source). TypeScript AST with lexical resolution, so a local fixture builder called `act` is NOT flagged; `// bare-act-ok: <reason>` on the line above opts out, reason mandatory; anti-blindness: a self-test fixture plus per-directory file floors and a ≥1130 `act`-call-site floor; needs `npm ci`, so it lives here, not in `Static guards`), then **`npm run lint:use-server-exports`** (the use-server exports guard: a `'use server'` module may export only async functions (a non-async function, const/let/var, class, enum, `export default <non-async>`, `export * from` or a local `export { x }` of a non-async binding breaks `next build`) and may not re-export a type — `export type { X }`, `export type * from`, `export { type X }` — because Next's SWC transform leaves a runtime binding and the build logs `ReferenceError` while exiting 0; `export type Foo = …`, `export interface`, `withRateLimit(…)` consts and value re-exports `export { a } from './a'` are fine. TypeScript AST on the directive prologue, so needs `npm ci`; anti-blindness: self-test fixture plus a ≥240 `'use server'`-file floor), then **`npm run lint:e2e-fixture`** (the e2e-fixture guard: under `e2e/` — any filename — only `e2e/fixtures/test.ts` may VALUE-import `@playwright/test` / `playwright/test`; every other form is flagged (named, aliased, default, namespace, side-effect, `export … from`, `require()`, dynamic `import()`), configs may import only `defineConfig` / `devices`, type-only imports and the plain `playwright` library package pass. Keeps every spec on the dup-window probe fixture (#1387); `e2e/reporters/dup-summary.ts` is the run-time counterpart. TypeScript AST, so it needs `npm ci` and lives here; anti-blindness: a planted self-test and a 50-file floor), then the two raw-error ratchets — they parse the TypeScript AST, so they need `npm ci` and live here, not in `Static guards` — **raw error text** (`lint:raw-error-text`: on the TypeScript AST, a caught exception's own text may not reach the UI from a `'use client'` file — `<x> instanceof Error && <x>.message ? <x>.message` (R1), the `&&`-less `<x> instanceof Error ? <x>.message` (R1B), or `toast.*(` / `setError(` / `setMessage(` called with a catch binding's `.message`, or with the `.message` of an `<x> instanceof Error`-narrowed `<x>` (R2); a deploy-invalidated action id or "Failed to fetch" is not a message. Comments are not nodes and line wrapping is irrelevant. Per-file COUNT ratchet in `scripts/raw-error-text-baseline.json`: a higher count, a new file AND a lower count or a deleted file (stale) are all red, so the debt only shrinks; `--write-baseline` regenerates (and refuses to grow it); `// raw-error-ok: <reason>` as a REAL comment (parser trivia — a marker inside a string literal or on the previous statement's line does not count) on a line the node spans, or alone on the line directly above, opts out in place, reason mandatory; anti-blindness: planted positive/negative/opt-out/wrong-directive fixtures in `scripts/fixtures/raw-error-text/` run on every invocation plus a `'use client'` file-count floor), **raw database error** (`lint:raw-db-error`: the server half, on the TypeScript AST — a module whose directive prologue says `'use server'`, or that imports `'server-only'` (a server helper whose result a server action hands to the client, e.g. `lib/movements/submit.ts`; added 2026-11, #1926), may not return `{ error: <dbError>.message }` (`error`, `err`, `e`, `*Err`, `*Error`; `?.` and `?? '…'`/`|| '…'` tails included, quoted `'error'` keys too, `<a>.error.message` chains, a template literal with such a read in a `${…}` span, and a ternary with one in EITHER arm — `e instanceof Error ? e.message : '…'`, `isX(error) ? MSG : error.message`); deliberate business-rule raises go through `userFacingDbError` (`lib/supabase/user-facing-error.ts`), which passes P0001/EWT../SG.. through and redacts the rest; same per-file count ratchet (`scripts/raw-db-error-baseline.json`, shrink-only, `--write-baseline`), `// raw-db-error-ok: <reason>` opt-out (real comment on a line the node spans, or alone on the line above), planted fixtures in `scripts/fixtures/raw-db-error/`, file-count floors (one for the `'use server'` modules, one for the server-only ones, plus a combined floor, so losing most of one population cannot hide behind the other); known gaps — a function-level directive and `<call>(…).message` — are pinned in `scripts/__tests__/raw-db-error-matchers.test.ts`), then the **EWDS drift ratchet** (`lint:ewds`, `scripts/check-ewds-drift.mjs`, added 2026-12, #2788: on the TypeScript AST, no file's count of text below 12 px (E1), raw `gray`/`slate`/`zinc`/`neutral`/`stone` palette classes (E2), `bg-blue-600` (E3) or a hand-made `rounded-full` status pill (E4) may go up, and a new file starts at zero; the baseline `scripts/ewds-drift-baseline.json` only shrinks and a lower count must be written down (`--write-baseline`); `// ewds-ok: <reason>` opts out in place; anti-blindness: planted fixtures in `scripts/fixtures/ewds-drift/` plus a candidate-file floor), then the **safe-refresh ratchet** (`lint:safe-refresh`, `scripts/check-safe-refresh.mjs`, added 2026-11, #1948: no NEW bare `router.refresh()` in `app/` `components/` `hooks/` `lib/` — on Next 16.4.3 a refresh whose own request fails hard-reloads the page (offline: the service worker serves `/offline`, unsaved edits are lost), so refreshes go through `useSafeRefresh()` (`lib/ui/safe-refresh.ts`, hard-rules h34). TypeScript AST: a zero-arg `.refresh()` whose receiver lexically resolves to a `useRouter()` result of `next/navigation` (aliases, `useRouter().refresh()`, `const { refresh } = useRouter()` then `refresh()`, a `useRef(router)` `.current`) or is NAMED `router` (props / parameters), plus `router.refresh` passed as a value; same per-file count ratchet in `scripts/safe-refresh-baseline.json` (a higher count, a new file, a lower count and a deleted file are all red, so the debt shrinks one area PR at a time; `--write-baseline` refuses to grow it); `// bare-refresh-ok: <reason>` as a REAL comment on a line the call spans or alone on the line above opts out, reason mandatory; anti-blindness: planted positive/negative/opt-out fixtures in `scripts/fixtures/safe-refresh/` run on every invocation plus a scanned-file floor; needs `npm ci`, so it lives here), then **`npm run lint:authz`** (the server-action authorization guard, `scripts/check-action-authz.mjs`: every exported `'use server'` action and `app/**/route.ts` handler must reach a real AUTHORIZATION check, not merely an authentication one; per-export; `// authz-ok: <why>` opts out, reason mandatory. It moved here from `Static guards` with PR #1642 because it now parses with the TypeScript compiler API and so needs `npm ci`), then **`npm run lint:push-revalidate`** (the push-revalidate guard, `scripts/check-push-revalidate.mjs`: a client handler that `await`s a `'use server'` action and then `router.push()`/`router.replace()`es shows pre-action data on Back on Next 16 unless the action reaches a revalidatePath/revalidateTag/updateTag, directly, via same-module helpers or up to 3 hops of imported repo helpers; an opt-in `{ revalidate: true }` option must be passed by the pushing call; `// push-revalidate-ok: <reason>` above the push opts out, reason mandatory; docs/agent-guide/hard-rules.md#h21; it lives here for the same reason as native-confirm), then **`npm run lint:page-cover-keys`** (the page-cover-keys guard, `scripts/check-page-cover-keys.mjs`: a key listener (`keydown`/`keyup`/`keypress`) on `window` in the capture phase must call `isPageCovered()` from `lib/auth/page-cover` so it stands down under the account-mismatch cover, because the cover's own window-capture `stopImmediatePropagation` cannot silence a listener registered before it; document-level listeners are not flagged; `// page-cover-ok: <reason>` above the call opts out, reason mandatory; docs/agent-guide/hard-rules.md#h36), then the full unit suite, including the rate-limit ratchet and the replay-guard tests. Was `typecheck.yml` + `unit-tests.yml` until 2026-09-07; merged so each push pays `npm ci` once, not twice. **Skips draft PRs** and runs on `ready_for_review` (`npm run merge` marks a draft ready itself); converting the PR back to draft (`converted_to_draft`, 2026-11) cancels a run in flight. **Cost of the docs-only skip: ~20s of the runners a PR already boots** (a docs-only PR pays one billed minute per leg plus the aggregator, a code PR pays the same seconds before `npm ci`; drafts boot nothing). A separate `decide` job did this until 2026-10-07 and cost one billed minute on every non-draft PR event (~320 billed min/month) to save the suite on 2 of 252 merged PRs (Sep 7–Oct 6; 0 of the last 150). `main` is checked **nightly** (01:30 Manila, only when `main` moved in 26h) rather than on every merge since 2026-09-15 — 65 post-merge runs / 627 billed minutes in one week, every one green |
| `Replay from zero` | `migration-replay.yml` | `supabase/migrations/` `supabase/config.toml` `supabase/tests/` `scripts/check-relation-grants.mjs` `scripts/lib/relation-grant-invariant.mjs` `scripts/check-placeholder-history.mjs` `scripts/lib/placeholder-history-invariant.mjs` `lib/dmc/placeholder-history-inventory.json` `scripts/check-orphan-photo-refs.mjs` `scripts/lib/orphan-photo-ref-invariant.mjs` `lib/storage/orphan-photo-ref-inventory.json` `scripts/check-ai-grammar-read-all.mjs` `scripts/lib/ai-grammar-read-all-invariant.mjs` `scripts/check-catalog-checker-role.mjs` `scripts/lib/catalog-checker-invariant.mjs` `scripts/verify-sql-arms.mjs` `scripts/sql-arms/` `docs/audits/` (test input: two SQL arms read `ci-catalog.json`; non-`.md` files there are also not "docs-only") plus, since 2026-10-13, the rest of the arms' inputs and the local-skip rule: `scripts/lib/sql-arms-deps.mjs` `scripts/lib/store-groups-sql-fixture.mjs` `lib/movements/status-transitions.ts` `lib/option-lists/normalisation-cases.json` `__tests__/fixtures/sa-corrections/golden.json` `docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql` `scripts/lib/sql-arms-slots.mjs` `scripts/pipeline/lib/locks.mjs` (the `--all` slot queue, #1467) `scripts/lib/sql-arms-frozen.mjs` (the frozen-proof registry and skip rule the runner imports for `--skip-frozen`) `scripts/lib/sql-arms-shard.mjs` (the CI shard split, 2026-10-14) `scripts/lib/sql-arms-attempts.mjs` `scripts/lib/sql-arms-run-all.mjs` `scripts/lib/sql-arms-cache.mjs` `scripts/lib/sql-arms-trace-child.mjs` `scripts/lib/sql-arms-completeness.mjs` `scripts/lib/sql-arms-step.mjs` `scripts/verify-sql-arms-cached.mjs` `scripts/sql-arms-ci-pass-key.mjs` (the runner's assembly + attempt ledger, its extracted `--all` loop, and the LOCAL result cache and verify step, 2026-10-19 — `scripts/verify.mjs` is no longer on the list) (a SQL arm loads it, so a PR of only that file is not "docs-only" either). **No longer runs on push to `main`** (the post-merge replay of 2026-10-14 was removed 2026-11-11: the merge queue runs this workflow on the exact tree that lands, so the push run re-tested a proven tree) **but runs weekly on `main`** (`schedule`, Mondays 03:45 UTC) and on `workflow_dispatch`, as a backstop for what no path filter sees (Docker image, runner, node drift); a failure of either job in a run on `main` (the schedule, or a dispatch on `main`) files a `broken-main:migration-replay` tracking issue via the `tripwire` job, and a run where both are green closes it (`clear` job) | a real `supabase db reset` from zero — the only way to catch the migration failures no static check can. **Then `npm run verify:relation-grants` over the composed result**, the one place a CATALOG-STATE invariant can be asserted across the WHOLE history (a `DO` block inside a migration only judges the state at its own position, so migration N+1 can re-open what N asserted shut). Four rules: (1) a relation whose RLS admits no `anon`/`authenticated` rows, or a sequence, must carry no session-role grant; (2) **the anon zero ratchet** — `anon` must hold NOTHING on ANY relation in `public`, any relkind, table ACL or column ACL or a grant to PUBLIC, because rule 1 is conditional and a PERMISSIVE policy naming anon or PUBLIC satisfies it by construction, which is how eight tables escaped two migration-text sweeps. `authenticated` is deliberately not in rule 2 (it legitimately holds ~220 relations); instead two verb rules judge it without a count: (3) on a view or matview a session role may hold SELECT and nothing else, and (4) on a table SELECT/INSERT/UPDATE/DELETE and nothing else — TRUNCATE is the one table verb RLS does not gate, so a policy never excuses it. No allowlist — the only escape is an asserted-both-ways `EXCEPTIONS` entry (1 today, an `authenticated` sequence grant). It **self-tests first**, 43 manufactured violation shapes in rolled-back transactions, because a catalog query that has gone blind reports a clean run exactly like a compliant database; then `node scripts/check-catalog-checker-role.mjs --docker` (the weekly production checks' login, `catalog_checker`, must hold its three functions and no other privilege, membership or ownership after the whole history; its controls are SQL arms); then `npm run verify:placeholder-history` (every FK into `employees` classified in the DMC placeholder-history inventory; self-tests first), then `npm run verify:orphan-photo-refs` (every column that could hold a photos-bucket reference is read by `get_orphan_storage_paths()` or listed with a reason in `lib/storage/orphan-photo-ref-inventory.json`, because the nightly cleanup cron deletes any photos-bucket object that function does not see referenced; plus every photos-bucket `storage.objects` name must survive `encodeURI` unchanged, as a belt-and-braces tripwire: `getPublicUrl` percent-encodes the key and, until 20261019121500 (#1503), `get_orphan_storage_paths()` compared un-decoded public URLs and would delete such a referenced photo; it now compares raw plus percent-decoded paths (proved by the `20261019121500-photo-paths-decode` SQL arm), so the check is no longer the safeguard, but a name `encodeURI` escapes is still never expected (`safeExtension` stops them) and other code may compare a URL with an object name undecoded; self-tests first, eight planted shapes); **then `node scripts/check-ai-grammar-read-all.mjs --docker`** (#1650: `ai_grammar_viewer_reads_all()` copies the read-all arm of `guard_uirs: read scoped` and `sa_critical_incidents: read own or higher`; pins both policies' complete definitions, no other SELECT policy, no RESTRICTIVE SELECT/ALL policy and the helper body over the composed replay, self-tests first: tightened policy, changed roles, RESTRICTIVE ALL/SELECT, edited helper; a failure means revisit the helper). **Then `supabase test db` (pgTAP, added 2026-10-06)** — the `supabase/tests/*.test.sql` allow/deny tests, run against the freshly replayed schema in the same job (a second job would pay the whole replay again). Local full verify runs the same seven post-replay database checks (grants, weekly-check login, placeholder-history, orphan-photo, policy snapshot, ai-grammar read-all, admin-tier) in its `db-grants` step. **Skips draft PRs** and runs on `ready_for_review` since 2026-09-15 — the same contract as `Typecheck + Vitest` (67 runs / 203 billed minutes in one week, most of them draft pushes); converting the PR back to draft (`converted_to_draft`, 2026-11) cancels a run in flight. **Stays path-filtered** — it is not one of the four required checks |
| `SQL arms` | `migration-replay.yml` | same list as `Replay from zero` (identical trigger, second job — including `supabase/tests/`, `docs/audits/` and the 2026-10-13 additions, so the two lists stay identical; same weekly schedule) | `node scripts/verify-sql-arms.mjs --all` — **in CI, since 2026-10-14, as parallel shards (three until 2026-12-04, six until 2026-12-12, eight since: #3009, eaglewatch-ph/eaglewatch#3087)** (`--all --shard i/8`; matrix job `sql-arms-shard`, named `SQL arms (shard i/8)`, 45 min each, `fail-fast: false`; `scripts/lib/sql-arms-shard.mjs` splits the specs by measured time, ~13 min of specs per shard since 2026-12-12 (~17.5 with six) instead of ~104 serial (173 specs, 2026-12-04); a stale weight only unbalances shards, it can never drop a spec). **`SQL arms` is now a tiny aggregate job** that `needs` the shards, runs `always()` and fails unless all eight succeeded, so its broken-main `tripwire` runs on `!cancelled()` (a cancelled or superseded run fails this aggregate on its cancelled shards and must not file a false issue) (it checks out the PR first, only so the merge gate's freshness check can read its "Merge <head> into <base>" checkout line, like the WebKit reporter job) — it is the one registered/required name; the shard names are excused in `NON_GATING_JOBS` (a red shard still blocks on its own, `verdictFor` blocks any red unregistered check). Local `verify` still runs the whole `--all` (called directly since 2026-10-13, so `package.json` is not an input; `npm run verify:sql-arms:all` remains an alias). **On `pull_request` it runs `--all --shard i/8 --skip-frozen --base HEAD^1`** in each shard (step "SQL arms (this shard's specs, frozen proofs skipped when unchanged)"): the checkout is GitHub's test-merge commit, `fetch-depth: 2` makes its first parent (the tested base) resolvable, and the runner skips the frozen proofs in `scripts/lib/sql-arms-frozen.mjs` (differential specs of batches already on prod) whose inputs did not change, failing closed to "run everything" on any doubt; the shard split is over EVERY spec, never the post-skip list, so every shard agrees on it even when one shard's skip failed closed and a skip only shortens its own shard; the zero-executed refusal is whole-run, and a shard whose specs are all frozen-skipped executes nothing and passes (a full serial run measured 34m50s on #1491). **`schedule`, `workflow_dispatch` and the merge queue (`workflow_call`) run plain `--all` (step "SQL arms (this shard's specs, nothing skipped)")**, and so does every PR while the repo variable `SQLARMS_SKIP_FROZEN` is `off` (the revocation switch, no code change). The shard jobs always run and report either way. **PR pass lookup (2026-10-19):** every shard first prints one digest over every file in `SQL_ARMS_DEP_GLOBS` plus the Node version as its first own log line (`scripts/sql-arms-ci-pass-key.mjs --print`, step "SQL arms pass key"). On `pull_request` a small HOSTED job, `SQL arms pass lookup` (`sql-arms-pass`, `--find`, `actions: read`; hosted because the token may not go to a managed runner above the permission ceiling), asks the GitHub API, per shard, for an earlier job of the SAME PR named `SQL arms (shard i/8)`, green on the same runner label, whose runner step really ran (not a skip), whose first logged digest equals this checkout's, and whose head carried `migration-replay.yml`, the key script and `sql-arms-deps.mjs` byte-identical (git blob ids). A shard skips (step "Skipped — this shard already passed on identical inputs", still reporting success) only when its own digest equals the lookup's and its `hit_<i>` is true. The proof is deliberately GitHub's own run/job/log record, never an Actions-cache entry: any code a PR runs can read the runner's cache token and forge a cache key, which would let a required check pass unrun. A push that changed only app code no longer re-runs ~25 min of arms. Until 2026-10-29 it never hit (the hosted runner cached Node 24.21.0, Ubicloud 24.22.0, so the digests always differed); both `setup-node` steps now set `check-latest: true`, pinned by `scripts/__tests__/sql-arms-pass-lookup-node.test.ts`. Any doubt (API error, no token, a changed trust file, a digest mismatch) is a miss and a normal run; the shards `need` the lookup but run under `!cancelled()`, so a skipped or failed lookup changes nothing; `schedule`, `workflow_dispatch` and the merge queue never look it up, so `main` still re-proves everything weekly, a new Postgres image included (the floating image tag is the one input outside the digest). The lookup is excused in `NON_GATING_JOBS` (it proves nothing itself). Revocation switch: repo variable `SQLARMS_PASS_LOOKUP` = `off`. — **local `verify` skips this step** when no file in `SQL_ARMS_DEP_GLOBS` (`scripts/lib/sql-arms-deps.mjs`) changed vs `origin/main` — `VERIFY_SQL_ARMS=always` forces it; CI never skips it on these paths, **and, when it does run, a local full verify re-runs only the specs not provably passed on this machine** (the per-spec result cache: `scripts/lib/sql-arms-step.mjs` plans through `scripts/verify-sql-arms-cached.mjs`; spec `docs/superpowers/specs/2026-10-16-sql-arms-local-cache-design.md`; `SQLARMS_CACHE=off` restores the plain command; CI never reads or writes the cache; `npm run verify:sql-arms -- --cached [--base <ref>]` hand-runs the arms through the same local cache, with the same read/publish rules as a full verify, via `verify-sql-arms-cached.mjs --hand`) — and `scripts/__tests__/sql-arms-deps-ci-coverage.test.ts` fails if a dependency is missing from the workflow or the registry — and runs every spec in `scripts/sql-arms/`, each running one migration's SQL against a throwaway Postgres from several deliberately different STARTING states, with controls that must FAIL. Replay-from-zero can express exactly ONE starting state and cannot assert that a control still catches its sabotage; that gap is what PR #1073 fell into (a postcondition true on prod, false from zero). **It ran nowhere until 2026-09-18** — `verify:sql-arms` sat in `package.json` named by no workflow, so all eleven proofs only executed when an author typed the command, and the failure they exist to catch is an OLD spec going stale (a renamed migration behind a `payloadFrom`, a fixture that drifted from its schema) which by definition nobody is looking at. `--all` re-runs every spec, not just the ones the PR touched, and **refuses to exit 0 on an empty spec directory** — a glob matching nothing reads in a log exactly like everything passing. Needs no Supabase CLI and no `npm ci` (node builtins + `docker`), so it runs as its own jobs (about 26 min of specs serial by 2026-10-14, since 2026-12-04 six shards of ~17.5 min after three reached 27-44 min (#3009), since 2026-12-12 eight shards of ~13 min (the slowest of six hit 21 min; `rls-b2-differential` alone is ~12 min, so that is the floor until it is split); shard cap 45 min) in parallel rather than queueing behind the replay and contending for the same Docker daemon. **Skips draft PRs**, same contract as the replay job (including the `converted_to_draft` cancel). **Locally `--all` first takes one of `SQLARMS_SLOTS` (default 2) machine-wide slots** (`scripts/lib/sql-arms-slots.mjs`, 2026-10-12): parallel sessions queue instead of all crawling past verify's step cap; waiting longer than `SQLARMS_SLOT_WAIT_MIN` (default 45) fails with the holders named and runs nothing. On CI the first slot is always free. **Local cached runs since 2026-10-19** (spec `docs/superpowers/specs/2026-10-19-sql-arms-cache-followups-design.md`, CI unchanged): specs that missed the cache run up to `SQLARMS_PARALLEL` (1–3, default 2) at a time, each extra one only on a machine-wide slot that is free at that moment (never waited for), and timing-sensitive specs (race arms, dblink, sleeps, timeouts, lock probes, or `export const SOLO = true`) run alone; a cached run with exactly one short spec (≤ 120 s last time) writes a priority ticket so a freed slot goes to it first (other waiters defer at most 10 min, not counted toward the wait limit; a running cached run hands over an idle slot between specs, at most 3 times); the cache key ignores comments between top-level statements of the runner/cache files (format 2) and no longer includes this workflow file |
| `WebKit date+time parity` | `datetime-webkit.yml` | `lib/datetime/` `components/datetime/` `scripts/lib/pht-element-entry.tsx` `scripts/lib/pht-element-hydration.mjs` `scripts/webkit-datetime-parity.mjs` `scripts/lib/{datetime-parity,load-pht-datetime,pht-datetime-cases}.mjs` `scripts/webkit-parity-needed.mjs` `scripts/lib/webkit-parity-needed.mjs` the workflow `package-lock.json` (**not** `package.json` since 2026-10-09) | two checks in one job. (1) a formatPhtDateTime preset printing different text in WebKit / Chromium / Node (iOS-only hydration 418); (2) the on-screen `<PhtDateTime>` element (`components/datetime/**`): the server (Node, `TZ=UTC`, production React) renders every preset x hour12 x title case, and WebKit and Chromium (Manila and a non-Manila device zone) each render the same cases INDEPENDENTLY and compare element by element with the server markup — text AND `datetime` / `title` / `class` attributes, which production hydration never checks — then hydrate the real server HTML, with an explicit hydration commit signal and a hard timeout (`scripts/lib/pht-element-hydration.mjs`). Runs on `macos-15` because only Apple ICU reproduces the " at " join (ubuntu WebKit prints ", "); drafts skip; converting the PR back to draft (`converted_to_draft`, 2026-11) cancels a run in flight. **Three jobs since 2026-10-09** so the registered name still reports on every PR the workflow triggers: `decide` (ubuntu, ~10s) answers run=true|false with `scripts/lib/webkit-parity-needed.mjs`, run from the **base** sha's copy (a PR cannot rewrite its own skip rule); `WebKit date+time parity (macOS)` is the real run, skipped (not registered, so a skip is fine) when run=false; the reporter job carrying the registered name `WebKit date+time parity` has `if: always()` and fails unless decide succeeded AND (run=false OR the macOS job succeeded). run=false only for a lockfile-only PR whose resolved `playwright` / `playwright-core` / `@playwright/test` versions are identical in the base and head lockfiles; every unreadable input, truncated file list, date/parity path or non-PR event runs the macOS job (fail closed). A skipped job reports `skipping`, which the merge gate refuses for an obliged check — never put the skip on the reporter |
| `Embed probe` | `embed-probe.yml` | `app/` `lib/` `supabase/migrations/` `supabase/config.toml` `scripts/check-postgrest-embeds.mjs` `scripts/lib/postgrest-embeds.mjs` `docs/postgrest-embeds-baseline.json` `package.json` `package-lock.json` (since 2026-10-29; the list is registered identically in `expected-checks.mjs`). **No docs-only skip, deliberately**: `isDocsPath()` classes `docs/**/*.json` as documentation, so a PR that edits only the baseline file would otherwise skip the probe; the path filters alone decide and every step of the job runs (`scripts/__tests__/embed-probe-coverage.test.ts`). **Skips draft PRs** (`ready_for_review` is spelled out, like `Replay from zero`); converting the PR back to draft (`converted_to_draft`, 2026-11) cancels a run in flight. Does NOT run on push to `main`; a nightly (18:45 UTC, 26h window, skipped only when `main` has not moved AND no `broken-main:embed-probe` issue is open) is the backstop and files / clears that issue (`tripwire` job + `clear-broken-main` step) | A PostgREST select that resolves on prod but not on the schema the migrations build (#1553: `temp_out_guards … detachments(name)` logged PGRST200 on every replayed stack because no migration created the FK). Replays the migrations (`supabase start` + `db reset`), then `scripts/check-postgrest-embeds.mjs` extracts every literal `.from('<t>')…select(<literal>)` chain in `app/` and `lib/` with the TypeScript compiler API and probes each distinct (table, select) with `GET /rest/v1/<t>?select=<sel>&limit=0` and the service-role key (views and `.rpc(` skipped; dynamic selects are listed as `unresolved`, report-only). A probe passes ONLY on HTTP 2xx; `PGRST200/201/100/205`, `42703`, `42P01` are **schema** failures (new ones fail; pre-existing ones live in `docs/postgrest-embeds-baseline.json` with a reason, and an entry that now passes or no longer exists fails as **stale**); 401/403, 5xx, timeouts, transport errors, non-JSON and unknown codes are **infrastructure** failures that fail the run and can never be baselined; zero successful probes fails. Prints extracted / probed / passed / baselined / unresolved / failed counts. Proves schema resolution, not RLS (the e2e specs cover the app role). Locally it is the tail of the `db-grants` step in `verify.mjs` |
| `Test integrity` | `pipeline-guards.yml` | **EVERY PR** (`when: 'always'`) — a commit **status**, not a check run (`reportedBy: 'status'`) | one of the autonomous pipeline's two tamper-proof guards. Its rules live in `scripts/pipeline/ci-guards-run.mjs` (vendored with the pipeline onboarding) and `.claude/pipeline.yml`, not here — this table records only that it must report. Runs on `pull_request_target`, so the workflow, `scripts/pipeline/` and `.claude/pipeline.yml` come from the **base** branch and the PR cannot change how it is judged; the PR's code is fetched as data and never executed. Published as a status on the head sha, which is what branch protection requires |
| `Hard-stop scan` | `pipeline-guards.yml` | **EVERY PR** (`when: 'always'`), a commit status like the one above | the pipeline's other guard, from the same job and script; per the pipeline's design it is also what validates the timing of a `human-approved` label, which `npm run merge` only honours with a verified receipt on the head (below). The same job publishes both statuses |

**`SQL arms` as the pipeline's final-gate proof (2026-10-20, #1528).** For an eligible PR the pipeline's final gate accepts GitHub's
`SQL arms` job instead of re-running the step on the Mac (`verify.deferrable_steps` / `ci_proof` / `ci_proof_inputs` in
`.claude/pipeline.yml`, read from the BASE branch). Eligible = a green `SQL arms` of a `pull_request` run for this PR whose tested merge
commit has the exact tree of the head being merged; the gate waits up to 30 minutes for it (`ci_proof_wait_minutes`, 30 since #1548 added typecheck + unit; measured
10.6-15.4 min over 14 runs for sql-arms), and the final-gate route readies the PR early so it runs alongside the gate's Mac verify (the `review` skill readies every PR before CI anyway). A shard the pass lookup skipped
counts, because the lookup revokes a pass when any same-digest execution of that shard failed (`sql-arms-ci-pass-key.mjs`). **Ineligible**
(the gate falls back to a full Mac verify): a PR touching `.github/**`, `.claude/pipeline.yml`, `scripts/verify*` or a
`ci_proof_inputs` glob (the pass key, `scripts/lib/sql-arms-*.mjs`, `scripts/pipeline/lib/locks.mjs`; the config comment says why).
A PR that touches no sql-arms input is skipped locally as before. **Revoke** by editing `.claude/pipeline.yml` (effective on merge):
remove only the sql-arms entries while other steps stay deferrable, or all four keys when it is the last proof; the lookup alone is
switched off with repo variable `SQLARMS_PASS_LOOKUP` = `off`. *First live DB PR through the gate (#1546, head 936c1a52e, merged 2026-10-28):* the gate used GitHub run 40665675396 attempt 1 for sql-arms (`ci-proof-used` event on the PR); no fallback. Mac: the full verify with sql-arms deferred took 11.1 min (09:37:51-09:48:56Z; unit, 6m52s, was the longest step), 0 min of SQL arms. CI: 3 shards = 7.6 + 11.8 + 8.2 = 27.6 runner-minutes, 12.9 min wall from run start to the green `SQL arms`; GitHub's result landed 1m20s after the local verify finished, and the gate (10:02Z, after review) waited 0 min. A shard skipped by the pass lookup still has not been seen (it could not happen before the Node fix above); when the first one appears, re-probe the gate's `ciProof()` against it.

**RLS admin-tier guards (2026-10-12, `docs/rls/README.md`).** Three steps and one weekly job, inside jobs already
registered above — none is a separate check name, so each reds its job (`Static guards` or `Replay from zero`):

| Step (job) | Workflow | Runs when the PR touches | Catches |
|---|---|---|---|
| `RLS admin-tier ratchet` (`Static guards`) | `static-guards.yml` | every PR (the job's own trigger) | `npm run lint:rls-admin-tier`: a migration at or after 20261012200000 whose policy or function gates on `'admin'` without the tier (directly, or through a legacy function it calls) or whose POLICY calls a tier helper outside `(SELECT …)` (the unwrapped-helper rule applies to policies only; a new function is checked for the `'admin'` literal and for legacy callees); DO bodies and EXECUTE strings are scanned. Opt out in place: `-- admin-tier-ok: <object> — <why>`. **Cannot see** policies a migration builds at REPLAY time from the live catalog (the 20260509140000 generator); the catalog audit and the snapshot cover those |
| `RLS active-account gate ratchet` (`Static guards`) | `static-guards.yml` | every PR (the job's own trigger) | `npm run lint:rls-active-gate`: a policy part in `docs/rls/policies.snapshot.json` or a public function (latest definition in `supabase/migrations`) that is a role gate (`profiles.roles` test, or a call to `is_admin_tier` / `has_admin_tier_role` / `is_inspection_supervisor` / any wrapper of one) with no `is_active_user()` / `status = 'active'` / active-aware helper. Legacy hits live in `docs/rls/active-gate-baseline.json` (may only shrink: a baselined entry that stops being a hit also fails). Function opt-out: `-- active-gate-ok: <function> — <why>`. **Cannot see** functions built in DO bodies or EXECUTE strings, nor WHICH account a `status = 'active'` constrains (any one in the text counts, even about another table or OR branch) |
| `Policy snapshot` (`Replay from zero`) | `migration-replay.yml` | same list as `Replay from zero`, plus `scripts/snapshot-policies.mjs`, `scripts/lib/policy-snapshot.mjs` and `docs/rls/` | `npm run verify:policy-snapshot`: the replayed policy catalog (`public` + `storage`) differs from `docs/rls/policies.snapshot.json`. A PR that changes a policy regenerates it (`npm run snapshot:policies`). **Cannot see** role checks written in TypeScript (R2) or grants |
| `Admin-tier ratchet and helper contract` (`Replay from zero`) | `migration-replay.yml` | same list as above, plus `scripts/audit-rls-admin-tier.mjs` and `scripts/rls-admin-tier/**` | `npm run verify:rls-admin-tier`: a legacy `'admin'`-gated policy not in `docs/rls/admin-tier-baseline.json`, the `is_admin_tier()` / `is_admin()` / `is_admin_or_supervisor()` contract, a forced-generic-plan cross-user probe, and self-tests that prove each check bites (census floors fail a blind read). **Cannot see** TypeScript-side role checks (R2) |
| `RLS policy drift` (weekly, `definer-drift.yml`) | `definer-drift.yml` | schedule only; not registered | `npm run audit:rls-admin-tier` and `npm run audit:policy-drift` against PRODUCTION, read-only, `--no-self-test`; opens/closes the `rls-drift` issue. Catches a policy created or edited by hand on prod, a stale `policies.prod-only.json` entry, and a mass-stale baseline |
| `Time-bomb tripwire` (nightly, `time-bomb.yml`) | `time-bomb.yml` | schedule + `workflow_dispatch` only; not registered | The unit suite with the clock run N days ahead (`VITEST_CLOCK_OFFSET_DAYS`, default 7; `vitest.clock-offset.ts`): a test that hard-codes a date and does not pin the clock fails here about a week before it breaks `main`'s own nightly (#1739). Opens/closes the `time-bomb` issue. A red file is either a real bomb (pin the clock) or a false alarm from comparing the shifted clock with another clock source (use `realWallClockNow()`). **Cannot see** a bomb further out than the offset, nor one whose date comes from somewhere other than `Date` (a database `now()`, a fixture file) |
| `Affected-unit shadow report` (nightly, `ci-unit-shadow.yml`) | `ci-unit-shadow.yml` | schedule + `workflow_dispatch` only; not registered | Stage 1 (shadow) of affected-only Vitest on PR pushes, a MEASUREMENT, never a gate. On every ready PR push `checks.yml` writes `unit-plan-a<N>` (which test files an affected-only run would pick: `scripts/ci-unit-plan.mjs`, a step at the end of the `Typecheck + lints` leg) and each full shard writes its Vitest JSON (`unit-results-a<N>-shard-<S>`); every step is `continue-on-error` and the full shards still run and prove `unit` unchanged. This nightly pairs a plan with the SAME attempt's full results (`scripts/ci-unit-shadow-compare.mjs`): a test that failed in the full run but is not in an `affected` plan is a miss; incomplete pairs are inconclusive. Report (job summary + `unit-shadow-report` artifact) per planner version: affected-candidate vs full-fallback pairs, selected fraction, fallback rate, misses with run links. Activation (stage 2, separate PRs + the owner's go) needs >= 150 complete affected-candidate pairs and 0 misses on the final planner version (any planner change restarts the count). Turn off: `gh workflow disable ci-unit-shadow.yml` |

**Transitional — read this if every open PR is blocked on "Test integrity".** A
`pull_request_target` run uses the workflow file from the **base** branch, so a PR
opened (or last updated) before `pipeline-guards.yml` reached `main` has no
statuses, and `npm run merge` reports "expected status … never reported". Give it
a `pull_request_target` event once the file is on `main`: push, close and reopen,
mark it ready, or add and remove a label (`labeled`/`unlabeled` are in its
trigger list). The PR that *introduces* `scripts/ci-docs-only.mjs` is the same kind
of case in miniature — its base has no copy, so the decide step cannot run it and the
suite runs (the safe direction).

**`pipeline-guards.yml` is registered, not a `KNOWN_NON_GATES` entry, on
purpose.** An excused file owes no report, so a PR on which the guards silently
never ran would merge — the exact failure this directory exists to prevent. Its
one job, `pipeline-guards`, is the *producer* of the two statuses and is listed in
`NON_GATING_JOBS` instead (a red or cancelled run of it still blocks, because
`verdictFor` blocks on any red non-advisory check, and its last step turns an
unfinished evaluation into an `error` status). The status registrations are
validated against the workflow's quoted context strings rather than against a job
name (Direction 2).

### Deliberately NOT gates

Listed in `KNOWN_NON_GATES` in `scripts/lib/expected-checks-matchers.mjs`, each with its
reason, unless its bullet says otherwise (`definer-drift.yml` below is not in that
list), so that *not* registering a workflow stays a decision rather than an
oversight:

- **`e2e.yml`** — opt-in per PR via the `run-e2e` label (it runs ONCE per opt-in, on the label event or when a labelled PR is marked ready; a later push does not re-run it since 2026-11-11 — the merge queue's `Queue gate` re-runs it on the tree that lands, for a group with a labelled member — and the push's `synchronize` run exists only to cancel a suite in flight on the now-stale head, its jobs skip; between 2026-10-19 and 2026-11-11 every push on a labelled PR re-ran it; since 2026-11 no draft event starts it and marking a labelled draft ready (`ready_for_review`) starts it — the review skill adds the label to high-risk PRs just before `gh pr ready`; other label events, unlabelled pushes, draft pushes and every draft event except `converted_to_draft` get their own concurrency group, so they never cancel a suite in flight; `converted_to_draft` (2026-11) takes the real per-PR group, so converting a PR back to draft cancels its running suite while every job still skips it), plus a **nightly** run
  against `main` (02:00 Manila, skipped only when `main` has not moved in 26h **and** no `broken-main:e2e` issue is open — see "The quiet-main skip never hides a red main" below). It
  ran on every push to `main` until 2026-09-07, which was 12 runs / 230
  runner-minutes in three days — a quarter of everything CI spent — for a
  suite that tests the tip and whose verdicts therefore mostly duplicated each
  other. The trade is that a browser-only regression now surfaces the next
  morning instead of ~30 min after the merge; the migration replay-from-zero
  that actually took `main` down (#735, #751) is not part of that trade. It
  does not run on most PRs, so an obligation to report would block every
  merge. `migration-replay.yml` is the always-on subset that *is* registered. It runs **`--project=chromium`**, not the whole config: the
  `webkit-phone` project belongs to `tap-target-measure.yml` below, which is the
  workflow that installs WebKit. A bare `playwright test` here failed all 10
  tap-target specs on every push to main with `browserType.launch: Executable
  doesn't exist` — a browser that was never installed, not a product defect.
  **Production server, not next dev:** the job runs `npm run build` and the
  suite step sets `E2E_SERVER=start`, so Playwright boots `next start -p 4000`.
  next dev on this ~7GB runner restarted itself 3–5 times a run (Next 15.5
  exits when used heap passes 80% after a request), killing in-flight requests
  — each restart that landed in a first attempt showed up as a "flaky" test —
  and raising its heap only ran the runner out of memory (two lost runners).
  Production mode has no dev fallback secrets, so the suite step sets throwaway
  `UNSUBSCRIBE_SECRET` / `TRAINING_GATE_COOKIE_SECRET`. Every run's job summary
  carries `app server (next start): N memory restarts · … · min free RAM …`
  (`scripts/dev-server-memory-report.mjs`, fed by `scripts/sample-memory.sh`;
  raw samples in the `dev-server-memory-<i>` artifacts, one per shard), with a `::warning::` on any
  restart or when free RAM drops under 10%. Local runs and the WebKit
  tap-target workflows still use next dev. A flake leaves only its passing retry
  recorded (`trace: on-first-retry`); to keep the trace of the failed attempt
  too, run the workflow by hand with "Record every attempt"
  (`gh workflow run e2e.yml --ref <branch> -f trace_all=true`) — opt-in,
  because it roughly doubles the suite.
  **Sharded in three (2026-12-12, continues eaglewatch-ph/eaglewatch#2944):** the suite was one job (`workers: 1`
  on CI, ~14 min of specs after ~5 min of setup); it is now job `e2e-shard`, a matrix of three
  (`Playwright suite (shard i/3)`, `npx playwright test --project=chromium --shard=i/3`), each on its own runner with its
  own Supabase stack, build and browser, plus the `e2e` aggregate job that keeps the old check name **`Playwright suite`**
  (needs the shards, `!cancelled()`, fails unless all three succeeded, hosted runner; the same shape as `SQL arms` over
  its shards). The workflow's `tested_sha` output, the broken-main tripwire and the clear step hang off the aggregate.
  Shard artifacts are `playwright-report-<i>` and `dev-server-memory-<i>`; each shard prints its own
  dup-window summary and `app server` memory line. Tests (not files) are split across the shards (`fullyParallel`), so
  one spec file's failures can show up in several shard reports. The shard count lives only in the matrix; the job name
  and `--shard=` read it as `strategy.job-total`. Expect ~10-11 min wall-clock instead of ~19.
- **`tap-target-smoke.yml`** + **`tap-target-smoke-auto.yml`**, both calling
  **`tap-target-measure.yml`** (`workflow_call`, the one copy of the job) —
  render the phone-first guard / SA routes in
  **WebKit** at iPhone-13 metrics and measures every touchable control, failing
  on anything under 44px or any field under 16px. Each `useTableView` route is
  measured twice: once as it lands, and once with its view preference seeded to
  `'table'` (see `TABLE_VIEW_ROUTES` in the spec) so the dense layout is
  measured deliberately rather than whenever the hydration race happens to
  leave it there.

  **When it runs on a PR (decided 2026-08-27).** Two paths in, split by cost.
  Measured over the last 80 squash commits on `main`:

  | path set | share of PRs | trigger |
  |---|---|---|
  | `components/**` + `app/dashboard/reports/{guard,securityassistant}/**` | **61%** | `run-tap-smoke` label |
  | `lib/ui/tap-target.ts`, `e2e/tap-targets/**`, `e2e/fixtures/**`, `playwright.config.ts`, its own workflow | **6%** | automatic |

  A paths filter on the first set is "run on every PR" wearing a filter, and it
  stands up a full ephemeral Supabase stack plus a browser on a Free-plan
  allowance that has already been exhausted once (2026-08-26). It is **6m13s**
  end to end (measured on its first PR run, 2026-08-27) — much cheaper than
  `e2e.yml`'s 27–29m, so this is a judgement call rather than an obvious one,
  and worth revisiting if the allowance stops being the binding constraint. The second set
  runs automatically because those changes are rare *and* total: `tap-target.ts`
  re-sizes every swept surface simultaneously, and the spec / fixtures / config
  decide what the smoke *measures* — a fixture that stops producing rows turns a
  route's case into a clean run against an empty page, the one failure this
  suite cannot self-report. `workflow_dispatch` always runs. **`main` is measured
  nightly** (02:30 Manila, 30 min after the E2E nightly, skipped only when `main` has
  not moved in 26h and no `broken-main:tap-smoke` issue is open) rather than on every merge — the per-merge run fired on 61%
  of merges at ~7 min each (85 runner-minutes in the three days measured) and
  mostly re-measured the same tip. Advisory either way: a short tap target is
  an annoyance, not an outage, so next-morning is proportionate. The tripwire
  and the self-closing issue key on `schedule`.

  The two paths are two **workflows** (since 2026-09-15), because a workflow
  gets one `pull_request` block and `paths` there would apply to the `labeled`
  type too — the label would then only work on PRs already touching those
  paths, i.e. it would be removed from exactly the broad surfaces it exists
  for. `tap-target-smoke-auto.yml` carries the `paths` filter, which GitHub
  evaluates before booting anything; `tap-target-smoke.yml` carries the label
  (a job-level `if:` on the label *name*, so any other label boots no runner),
  the nightly and `workflow_dispatch`. Until then one workflow did both with a
  ~5s `decide` job that read the file list from the API — and a runner boot is
  billed as a full minute, so that job cost 73 minutes in the week of
  2026-09-08 to answer "no" 60 times, once per `ready_for_review`.

  **It no longer re-measures on every push (2026-09-07).** `synchronize` was
  dropped from the trigger: 26 PR runs in three days were mostly the same few
  PRs re-measuring after each fix-up push. A PR whose diff touches the
  automatic path set measures on `opened` (non-draft), `ready_for_review` and
  `reopened`; any PR measures whenever the `run-tap-smoke` label is *added*.
  To measure again after more pushes, remove and re-add the label or re-run
  from the Actions tab; the nightly measures `main` regardless. The automatic
  half skips drafts; a label on a draft is an explicit ask and is measured.

  Still not a merge gate: a red says plenty, but it does not run on most PRs, so
  an obligation to report would block every merge.

  It exists because the `shell tap targets` step above is grep-grade, and
  *both* halves of that leak. A file that is not on its allowlist is not checked
  at all — which is how `PageSizeSelect` shipped a **23px** `<select>` to the
  guard sound-off list, and `MobileSortControl` (an `md:hidden` control that can
  only ever be touched by a thumb) was sized with a `min-h` WebKit ignores on a
  select. And a file that *is* allowlisted still passes when what it renders is
  a **component** rather than a tag: `GuardSoundoffFilters` has been on the list
  since the portal sweep and imports `TAP_MD` itself, yet all three of its
  controls were 40px, because they are `<SearchableSelect>`.

  WebKit specifically. A native `<select>` ignores `min-height` and discards its
  padding in WebKit and only there, so the same markup measures 44px in Chromium
  and 23px on an iPhone — a Chromium run passes vacuously. The static step stays
  the always-on gate; this is the deeper, costlier confirmation.
- **`merge-audit.yml`** — the post-merge auditor. It *consumes*
  `expected-checks.mjs` to detect merges that went around the gates; registering
  it as a gate would be circular.
- **`merge-audit-selftest.yml`** — runs the audit against the most recently
  merged PR on any PR that touches the audit (or the libraries it reads through)
  and fails if it could not READ it. Not a gate: it runs only on those paths.
- **`prod-smoke.yml`** — the production smoke reconciler. Triggers: `deployment_status` (Production,
  `vercel[bot]`, terminal state only; its only job, `dispatch`, holds no secret and starts this workflow's
  `workflow_dispatch` on `main` with `-f deployment_id=<id>`, so the checking run reads the secrets from the main-only
  `prod-smoke` environment: see "`prod-smoke` environment" below), `schedule` once a day (`23 22 * * *` = 06:23 Manila, before the working day;
  every 6 hours until pipeline revision Phase 5, 2026-11 — the safety net for missed events and for deployments built
  from a commit that predates the workflow, whose event never fires it; the "could not check production" alert
  (`prod-smoke-blind`) fires after 2 blocked scheduled runs in a row, about two days) and
  `workflow_dispatch` (`-f pr=<n>` backfills a merged PR). Cost ~1 runner-minute per run. Each run samples what is
  live (GET-only, cookie-less `scripts/pipeline/smoke.mjs`), decides a verdict per unreported Production
  deployment and posts it as an append-only comment on the merged PR (`scripts/prod-smoke-report.mjs`): only
  deployments from the last 48 hours, at most 5 comments per run (the rest wait for the next run), and only the
  newest deployment when no earlier result exists (a first run never back-reports history: its comments carry a `prod-smoke-baseline` marker naming the baseline deployment, and
  later runs skip older ones). The run's verdict is the current state only: red while a failure is unresolved (no
  newer deployment has passed since; the newest deployment counts whatever its age), so a late event or a backfill of
  an already-resolved failure is reported but never red. An HTTP 429 from
  production is "could not check": the run backs off, retries for up to 5 minutes of elapsed time, then ends `inconclusive` —
  nothing is posted, no issue is filed and no push is sent, and an open issue is NOT closed. A Supabase outage
  (only `/api/public/health` failed, answering 503 with db/auth down, on both samples, AND the runner's own direct
  probe of the Supabase project confirms the same component down: secrets `NEXT_PUBLIC_SUPABASE_URL` +
  `NEXT_PUBLIC_SUPABASE_ANON_KEY`; Supabase answering directly, or either secret missing, keeps it `failed`) is `backend-down`, not red:
  the deployment is left undecided for up to 22 hours so a later run can still judge it, then gets a final
  `backend-down` comment; a single such run files no issue, sends no push (owner decision 2026-11-16) and does not close an open issue (#2055). Two scheduled runs in a row that end `backend-down` (about two days; then every other run, same cadence and Manila-day fallback as the blind alert) file ONE `prod-smoke-backend-down` issue and push (the `backend-down-streak` job, a marker job like `blind`, issues 2178 / 2180): a project-scoped outage (paused or billing-restricted project) or a wrong probe secret hiding a broken deployment config. A run that checked production and was not backend-down closes it (`clear-backend-down`, only while one is open: `backend_down_open`); a run whose sample carries an unconfirmed Supabase-down claim (`backendNote`) keeps it open (#2207). An inconclusive (429) run, a red run whose sample confirmed Supabase down and a red run whose sample was rate limited (a build failure replaced `inconclusive`) neither count toward the streak nor end it (#2202: the smoke job's `Supabase confirmed down this run` step marks the second; #2329: its `Production was rate limited this run` step marks the third). Because that silence
  trusts the probe secrets, the first healthy sample of every run also asks the probe about both components (the
  canary, #2125): if it says Supabase is down while the deployment's own health answered 200, the run says
  "Supabase probe misconfigured" and the probe counts as unconfigured for the rest of the run (a later 503 stays
  `failed`). The canary is confirmed before it is believed (a health re-read that now answers 503 means Supabase is
  really going down, so nothing is flagged; otherwise a second probe a few seconds later must also say down), and it
  pushes even on a green run: check the secrets `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`. A red
  verdict files a `prod-smoke-failed` issue (`broken-main-issue.yml`) and sends an ntfy push (secrets `NTFY_TOPIC`,
  `NTFY_SERVER`, `NTFY_TOKEN`; the push is skipped when `NTFY_TOPIC` is unset); green closes the issue — but the `clear` job only starts when the smoke step found a `prod-smoke-failed` issue open (`alert_open`, true whenever the lookup fails), so a routine green run bills one runner-minute. Runs main's
  code only (`ref: main`), holds no Vercel token, and **never rolls back** — it recommends the command. No
  `pull_request:` trigger, so not a gate and not in `expected-checks.mjs`.
  - **`prod-smoke` environment.** Every job that reads a secret (`smoke`, `notify`) declares `environment: prod-smoke`
    and runs only on `schedule` / `workflow_dispatch`; the `deployment_status` event (which has an EMPTY ref, so a main-only
    environment would reject it) runs only the `dispatch` job, which has `actions: write`, no secret and no checkout. The
    reusable-workflow caller jobs (`flag*`, which cannot take `environment:`) receive no prod secret. Same pattern as
    `ci-allowance` (Runners, "Credential"). `scripts/__tests__/prod-smoke-workflow.test.ts` pins all of it. To set it up
    (a repository that has never had it, e.g. a public copy):
    1. Create the environment with deployment branches limited to `main`, exactly as the `ci-allowance` steps 1 and 2 do
       (`gh api -X PUT repos/<owner>/<repo>/environments/prod-smoke` with `custom_branch_policies: true`, then the one `main` policy).
    2. Set the secrets **in the environment** (`gh secret set <NAME> --env prod-smoke --repo <owner>/<repo>`): `SMOKE_BYPASS_KEY`,
       `NTFY_TOPIC`, `NTFY_SERVER`, `NTFY_TOKEN`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` (the last two feed the
       backend-down probe; the anon key is public). Without them the behaviour is the documented one (no bypass header, no push, every 503 stays `failed`).
    3. Private repo today: the existing repository-level secrets of those names keep working, because a job that declares an
       environment also reads repository secrets. Only the environment itself (step 1) has to exist BEFORE this workflow merges,
       or GitHub creates it on the first run WITHOUT the main-only policy. Move the secrets into the environment
       at leisure and delete the repository-level copies.
    4. The first run's log must show the Supabase probe as configured (the step summary says so; values are never printed).
- **`claude-code-review.yml`** — AI review commentary, advisory by nature. It is
  also the one workflow listed in `ADVISORY_CHECKS` (see below), so a red
  `claude-review` is printed but does not block. **Opt-in per PR** since
  2026-09-15: `gh pr edit <n> --add-label run-review` (it reviewed every
  non-draft PR once between 2026-09-07 and then — 64 reviews / 245 billed
  minutes in one week, a tenth of the bill, mostly on PRs a Claude session had
  already reviewed before opening). To review again, remove and re-add the
  label, re-run from the Actions tab, or comment `@claude review this PR`.
  The review bills the Claude subscription rather than the API, but it is not
  free: a real review fans out 4 parallel agents plus a validation subagent per
  candidate issue and takes **~13 min** of runner time (12m53s on run
  35048614886), not the ~4 min claimed here until 2026-09-16, and the run still
  reports a non-zero `total_cost_usd`.

  ⚠️ **It had never posted a review to any PR** — #1125, #1140, #1144,
  #1147–#1152 all went green with zero comments and zero reviews. Two causes,
  both fixed 2026-09-16: the prompt omitted `--comment`, and the plugin's step 7
  says in so many words that without it the review is written to stdout and
  nothing is posted; and `permissions.pull-requests` was `read`, so the two
  write paths it delivers through (`gh pr comment`, the inline-comment MCP) were
  denied — `"permission_denials_count": 19` on that same green run. The same
  commit set `show_full_output: true`, because with it off a run that reviewed
  nothing and a run that reviewed everything produce identical logs, which is
  why this went unnoticed for over a week.
  **Update (public-copy prep, 2026-11):** `show_full_output` is now `false`. It was acceptable only while the repository was private;
  in a public copy the Actions logs are world-readable and the full stream can echo tool output that holds secrets. The review
  is still visible as the comments the plugin posts on the PR. Turn it on for one run on the private repo only, to debug.

  🚨 **Mark the PR ready for review before labelling.** Step 1 of the plugin
  stops the review outright if the PR is a draft (also: closed, trivial, or
  already commented on by Claude) — and this repo opens PRs `--draft` and keeps
  them drafts while iterating. The workflow's own `if:` has no draft test, so
  the job boots, runs green in ~2 min, and reviews nothing.

  ⚠️ **A change to this workflow's trigger cannot be proven on the PR that
  makes it.** The action refuses to run unless the workflow file is
  byte-identical to the default branch's copy ("Workflow validation failed …
  will begin working once you merge") and exits GREEN in ~2s having posted
  nothing — both of #1145's labelled runs did exactly that. Prove it on the
  first labelled PR AFTER the change merges. **A green `claude-review` job is
  not evidence a review happened**; the evidence is
  `gh pr view <n> --json comments` and
  `gh api repos/eaglewatch-ph/eaglewatch/pulls/<n>/reviews`.

  🚨 **Label ONE PR first and read what it produces.** Because the workflow has
  never posted anything, `--comment` has no track record here — nobody has seen
  the volume or the placement of this plugin's inline comments on an eaglewatch
  diff. It posts one inline comment per surviving issue, directly on the PR. A
  reviewer that comments badly at scale is worse than one that says nothing, and
  holding the label for a day is far cheaper than unpicking comments from six
  PRs. If the job log turns out to be unwieldy with `show_full_output: true`,
  the quieter swap is `display_report: true` — the final report in the Step
  Summary instead of every message; enough to answer "did a review happen and
  what did it say", not enough to debug a permission denial.
- **`broken-main-issue.yml`** — reusable (`workflow_call`), reports nothing itself.
- **`ci-allowance.yml`** — scheduled every 3 hours (plus `workflow_dispatch`, a dry run unless "apply" is ticked), no `pull_request:` trigger, deliberately not registered in `expected-checks.mjs`. The GitHub-side backup for `npm run ci:allowance`: it runs the tool with `--standby=200` on a GitHub-hosted runner (never a managed one, see `REQUIRED_HOSTED`) and acts only when the Mac's last check is more than 200 minutes old. Runbook: "GitHub-side backup" under Runners. `scripts/__tests__/ci-allowance-workflow.test.ts` pins its shape.
- **`claude.yml`** — `issue_comment`-triggered (also review comments, reviews and issues). The job-level `if:` requires an `@claude` mention AND an `author_association` of OWNER, MEMBER or COLLABORATOR on the triggering comment/review/issue, so nobody outside the repo boots a runner.
- **`definer-drift.yml`** — scheduled weekly against PRODUCTION, no `pull_request:` trigger, deliberately not registered
  in `expected-checks.mjs`. It also runs a weekly **Placeholder history drift** arm (`npm run audit:placeholder-history`, needs
  `SUPABASE_DB_URL`, label `placeholder-history-drift`): every FK into `employees` on production must be classified in the DMC
  placeholder-history inventory. A second weekly arm, **Orphan photo refs drift** (`npm run audit:orphan-photo-refs`, same secret, label
  `orphan-photo-refs-drift`), holds production to the orphan-photo inventory: a photo-like column that `get_orphan_storage_paths()` does not read
  is losing photos every night until it is fixed.
  The **Relation grant drift** job (label `relation-drift`) has a second step, `npm run audit:catalog-checker`: the login these
  checks use must hold what migration `20270415100200` gave it and nothing else (a replay runs the same check on every migration PR),
  and on production the secret must connect as that login.
  A third weekly arm, **RLS policy drift** (job `rls-drift`, label `rls-drift`), reads PRODUCTION's policy catalog (`npm run
  audit:rls-admin-tier` + `npm run audit:policy-drift`, same `SUPABASE_DB_URL`): see `docs/rls/README.md`.
  All five production jobs (the definer grant drift one included) connect with the one secret `SUPABASE_DB_URL`: the weekly checks use a
  login that can only read the catalog (role `catalog_checker`, migration `20270415100200`). Rollout order for an ops host that runs its
  own copy of this workflow file against this repository's code (`OPS_HOST` / `APP_REPO` below): (1) this change merged and its migration
  applied; (2) the ops host's `definer-drift.yml` updated to match before the next weekly run, because the definer grant job reads only
  `DATABASE_URL` now; (3) the role's login switched on; (4) `SUPABASE_DB_URL` pointed at that login last, because older script versions
  read more than the role may. A check that calls a new function needs a
  migration granting it to that role (and naming it in the same postcondition list, and in `ALLOWED_FUNCTIONS` of
  `scripts/lib/catalog-checker-invariant.mjs`).
  Every one of the five starts with a **Require the production connection secret** step that fails when `SUPABASE_DB_URL`
  is empty (M14, 2026-10): a missing secret fails the job and trips its tripwire instead of skipping green. The scripts keep
  `--skip-without-url` for local runs, and `scripts/__tests__/definer-drift-require-secret.test.ts` pins the step on each job.
- **`time-bomb.yml`** — nightly (19:15 UTC) plus `workflow_dispatch`, never `pull_request`, deliberately not registered in
  `expected-checks.mjs` (an early warning has nothing to obligate a PR to). It is a separate file from `checks.yml` so the required
  `Typecheck + Vitest` check and its registration stay exactly as they were. It runs the same two Vitest shards (same setup steps,
  `vars.CI_RUNNER_CHECKS || 'ubuntu-latest'` runner, 30-min cap, `RUNNER_GROUPS.CHECKS` in `scripts/lib/runner-groups.mjs`) with
  `VITEST_CLOCK_OFFSET_DAYS=7`: `vitest.clock-offset.ts` (a setup file of both Vitest projects) moves `new Date()` and `Date.now()`
  seven days ahead and nothing else, and `vi.useFakeTimers()` + `vi.setSystemTime()` still win, so a test that pins its clock passes. Unset,
  0 or a non-integer, the shim is an exact no-op (every other workflow and local run). No quiet-main skip: a clock-shifted verdict
  changes with the calendar, not only with `main`. On a red nightly the `tripwire` job files the `time-bomb` issue through
  `broken-main-issue.yml` ("Unit tests will fail within 7 days") — NOT `broken-main`, because `main` is not broken yet — and the next green
  nightly closes it (`.github/actions/clear-broken-main`). The fix is in the failing test: a real hard-coded date → pin the clock; a test that compares the shifted
  in-process clock with another clock source (child process, DB `now()`, file mtime) is a false alarm → compare against `realWallClockNow()`
  (`vitest.clock-offset.ts`). Reproduce with `VITEST_CLOCK_OFFSET_DAYS=7 npx vitest run <file>`. A manual dispatch takes an `offset_days` input (look 30 days out) and never files or closes the issue.

---

## How enforcement actually works

Branch protection blocks a merge only on the always-on required checks; the
path-filtered guards cannot be required, so three layers stand in for GitHub there:

**1. Before the merge — `npm run merge` (`scripts/merge-pr.mjs`).**
Re-derives the obliged checks from the PR's changed files and refuses to merge
when one is missing, red, or cancelled. The file list is the COMPLETE one: it is
paged through `gh api --paginate pulls/<n>/files` (`gh pr view` stops at 100, which
hid a migration at file 101+ from the replay guards) and tied to the head by
reading the head before and after. GitHub stops that endpoint at 3000 files — such a list
prints a WARN, earns no database-only skip, and on a refresh never drops an
obligation the PR already had. This is the layer that does the real
work. **Merging through the GitHub UI skips it entirely** (the UI still waits for
the required checks, but not for a path-filtered guard the PR owed).

One deliberate exception: `ADVISORY_CHECKS` in `expected-checks.mjs`. Being a
`KNOWN_NON_GATE` only means a workflow owes no report — it never meant its
failure was ignored, so until 2026-08 a red `claude-review` blocked every merge
despite this file calling it advisory. `ADVISORY_CHECKS` closes that gap: a
check named there is **printed but not blocked**, red or hung. It is deliberately
narrow — `e2e.yml` is a non-gate because it is opt-in, but a red E2E run on a PR
that opted in is a real failure and still blocks. The bar is that a red tells you
nothing about the diff. What prompted it: an upstream installer flake in
`claude-code-action` ([#1290](https://github.com/anthropics/claude-code-action/issues/1290))
turned `claude-review` red on every open PR on 2026-08-25 and blocked every
merge, with nothing wrong in any diff.

**Green against which main?** (since 2026-09-30.) A `pull_request` run tests
GitHub's merge of the PR into main *as main was when GitHub computed that merge*
— and GitHub reuses the PR's stored base, so a run created long after main moved
can still test the old one. #1228's green Vitest run was created nine minutes
after #1222 landed and still tested `Merge aea2d60a into 45ae7847`, a main from
before it; the two broke main together (#1234). So once every obliged check is
green, the gate reads which main each one actually tested — the `Merge <head>
into <base>` line `actions/checkout` prints in the job log — and compares it
with main's current tip (`scripts/lib/merge-freshness.mjs`). Every required check is first bound to the PR's current head through its job's `head_sha` — `gh pr checks` reads the last-commit rollup, which can still list the previous head's green runs just after a push — and the gate waits for the head's own runs rather than judge someone else's. A PR branch that
already contains the tip skips the log reads: whatever base the checks saw, the
merge is the branch itself. Stale, or unreadable, and the gate runs `gh pr
update-branch`, waits for the new runs and judges again (at most 4 times, or
`--max-updates=N`; before each update after the first it waits 2, 4, 6 min for main to
settle, then re-reads the head; then it refuses because main keeps moving, naming the
budget); `--no-update` refuses instead. **Skipped updates:** a stale check is still
trusted (no update, no new CI round) when the files main changed since the base it tested
(one compare call per base) touch nothing that check's `paths` watch, or when the PR
changes only migrations / SQL tests and main changed only app code (an allowlist: every
file under `app/`, `components/`, `lib/`, `hooks/`, `public/` or `docs/`, with a source /
asset extension, not a test file — so no `supabase/`, `scripts/`, `.github/`, root file,
config or `.json` data file). Any doubt — compare error or rate-limit wait, a diverged
status, 300+ files, main or the PR head moving meanwhile — keeps the update. Residual risk: code that
breaks only together with the PR's schema change is caught after the merge by e2e / the
nightly. `--strict-fresh` turns the skip off. **Behind but disjoint:** under `--no-update` /
`--expect-head` (the pipeline's form, which cannot update the branch) a stale PR is still merged
when main's *tip* `.claude/pipeline.yml` (read by sha, never the PR's copy) sets
`merge.behind_base: disjoint` and main's new files share no path with the PR, touch no CI / toolchain
input (built-in globs, `verify.ci_proof_inputs`, `merge.behind_base_stale_paths`) and remove nothing in
a top-level directory the PR changes; GitHub must call the PR mergeable and main must not move meanwhile
(`assessDisjointBehind`, logged as `BEHIND, ACCEPTED` / `BEHIND, NOT ACCEPTED: <why>`). **Rate limits:** a rate-limited `gh` call
backs off 60 / 120 / 240 s, all inside one 10-min gate-wide budget; a failing
`gh auth status` ("token invalid") during a limit is probed via the free `gh api
rate_limit` and is not a logout. It pins the
merge with `--match-head-commit` so a push that lands after the verdict cannot
ride along. The update is only pushed once the PR is out of draft with nothing
pending, so it cannot trigger the ready-for-review cancel race — except for a
**draft that is already behind main** (2026-10-09): that one is updated *before*
`gh pr ready`, because drafts run nothing, so the one full run after
`ready_for_review` is on the head that merges (readying first paid a full run on the
stale head and a second after the loop's update, ~633 billed min/month). Not done under
`--no-update`, `--expect-head`, or `needs-human` + `human-approved` (the approval
receipt is for the current head; a new head would void it); it counts toward
`--max-updates`.

**Pipeline form (2026-10-06).** The autonomous pipeline merges with
`npm run merge -- <pr> --no-update --expect-head <sha>`. `--expect-head` takes the
**full 40-hex sha** (also `--expect-head=<sha>`); an abbreviated one is a usage error,
because a 7-character prefix can be brute-forced (~2^28 commits) and a colliding commit
would satisfy a prefix compare. The comparison is equality. It refuses when the PR's head
is not the commit that was reviewed — at the start, when the checks were read, and again
immediately before `gh pr merge` — and the merge stays pinned with
`--match-head-commit` to that head. The gate also honours labels, re-read right before
the merge: `awaiting-review` and `pipeline-blocked` refuse; `needs-human` refuses
**unless** the PR also has `human-approved` **and that approval is verified for the head being
merged**: (1) the label's latest `labeled` event was made by an approver (`ci.approvers` in
`.claude/pipeline.yml` — here `ianjamila`, listed by login because the repo is org-owned since
2026-11-09 and an org repo with an empty list trusts nobody (empty = the owner of a user-owned repo); mirrored by
`CONFIGURED_APPROVERS` in `merge-gate.mjs` and held to it by a test), **and** (2) that exact head sha
carries a **verified receipt** — the commit status `pipeline-approval: human-approved` the approver's
`labeled` run of `pipeline-guards.yml` posts on it. A receipt counts only if it passes the same checks as the
guard statuses (below: bot creator, the genuine attempt-1 `pipeline-guards.yml` run of this repository about
this PR and head, running when the receipt was posted), it is not older than the latest labeling, its
description names the label and the approver, and the **verdict artifact** of the run it points at records
that label and that approver. The labeled event's actor alone is no longer enough: a receipt is per sha, so an
approval given to an older head never covers a newer one (push, review, *then* label), and a status forged with
a token or by a spoofing run on a side branch has no genuine artifact. Anything unreadable fails closed. The
`Hard-stop scan` status, which must be green for the current head, carries the timing half. `test-change-approved`
is not read by the gate (it only steers `Test integrity`, judged through its own status). An unknown
`--option` is a usage error, not silently ignored.

**Whose word counts for `Test integrity` / `Hard-stop scan`** (security review,
2026-10-06). A commit status is the weakest thing the gate reads: any token that can write
the repo — the owner's, which the agent shell holds — can post one. For the two
`reportedBy: 'status'` contexts, the gate and the post-merge audit count a status only if
all of these hold, and an uncounted status is simply absent (so the guard reads "never
reported" — a block), with a `WARNING` line naming why:

1. **Creator** — `creator.login` is `github-actions[bot]`. Statuses by anyone else are
   ignored, including a later spoofed `success` over a real `failure`; a spoofed
   `failure` is ignored too (the real status stands).
2. **Everything else is the vendored `scripts/pipeline/lib/guard-provenance.mjs`** — the one implementation, shared
   with the pipeline's own orchestrator; EW keeps no copy (`checks-read.mjs` only adapts `gh` to it). The
   `target_url` must be an Actions run **of this repository** (`GET actions/runs/<id>`) that
   - ran `.github/workflows/pipeline-guards.yml` (any `@ref` suffix stripped) on `pull_request_target`
     (that event takes the workflow file from the PR's *base* branch, so an agent could push a branch `x`
     with an edited copy and open a PR into it; that run posts success as the bot),
   - is **attempt 1** (a re-run can execute an older guard revision and post a fresh success over a newer
     failure, so re-runs never count — push a commit or close and reopen the PR),
   - ran from a source commit (`head_sha`) that is main or an ancestor of it
     (`compare/<sha>...main` is `identical` or `ahead`),
   - lists **this PR** at **this head sha** with base `main` (an empty list, as for a fork PR, is untrusted;
     `target_url` is chosen by whoever posts, so a spoof can point at ANY genuine run), and
   - was running when the status was posted: run `created_at` − 10 s ≤ status `created_at` ≤ `updated_at` + 10 s.
3. **Verdict artifact** (for a `success` status) — the genuine run uploads
   `pipeline-verdict_v1_<head>_<integrity>_<hardstops>[_<label>_<login>]`; a success counts only if the
   artifact of the run it points at says `success` for that context's check. A spoofing run cannot add an
   artifact to somebody else's run, so it can no longer vouch for a success by pointing at a genuine run of the
   same PR and head that is still in progress. A run with no artifact (in progress, cancelled before the upload,
   deleted) fails closed. A `pending` / `failure` / `error` status gets rules 1-2 only: it can only block.
   Any lookup error is untrusted.

**Which status is judged, and what a check run can do** (Codex review). The verdict is the
**latest creator-trusted status per context, judged on its own**: if that one fails
provenance or binding the context is untrusted and blocks — it never falls back to an older
status that verifies (a rerun under the same run id would otherwise hide its newer
failure or pending behind the earlier success). The run **and its artifact list** are re-read on every poll (its
`updated_at` and attempt are mutable, and a run in progress has no artifact yet); only the immutable facts —
that the workflow's source commit is on main, and the repository's name — are cached. And the verdict comes **exclusively from
statuses**: a *check run* named like a status verdict (`Test integrity`, `Hard-stop scan`)
is ignored with a warning and can neither satisfy nor shadow it — except a **failed or
cancelled** one, which is kept and blocks (a red job of that name can stop a merge, never
allow one). Direction 2b of `npm run lint:checks` also refuses any workflow that defines a
job with such a name.

**Residuals.** (a) The workflow on `main` is the trust anchor, so changing it changes the judge.
Since 2026-10-09 branch protection with `enforce_admins` closes direct pushes to `main` (the
owner's included), so such a change lands only through a PR, as an owner-merge hard stop. (b) The
code of the genuine job is the trust anchor; a workflow with `actions: write` can only *delete* an artifact,
which fails closed. (The old residual — a concurrent spoofing run pointing at a genuine in-progress run of the
same PR and head — is closed by the verdict artifact.)

**2. After the merge — `merge-audit.yml`.**
Runs the same derivation on what actually landed — the PR's complete file list,
read through the same paged `pulls/<n>/files` helper as the gate — and files an
issue when a merge went around the gate (label `merge-bypass`). A read that
cannot answer is `unaudited`, never a silent clean: it files ONE `merge-audit-blind`
issue with gh's own error (until 2026-10 every merged PR was skipped that way and
nothing noticed). Re-audit any merged PR: `gh workflow run merge-audit.yml -f pr=<n>`.
Once a merged branch is deleted GitHub empties `pull_requests` on its guard runs, so the
audit re-binds the genuine run to the merged PR (same repo, branch and head; refused if any
PR from that branch targets another base or was ever retargeted — the downgrade spoof; a
history or run it cannot read makes the audit `unaudited`); see
`withMergedPrBinding` in `scripts/lib/checks-read.mjs`. The merge gate never re-binds.

**3. After a red main — the tripwire jobs.**
`static-guards.yml`, `checks.yml`, `tap-target-measure.yml`, `e2e.yml` and
`definer-drift.yml` (and `time-bomb.yml` and `ci-allowance.yml`, whose labels are their own) each have a `tripwire` job (`if: failure() &&
github.event_name == 'schedule'` for the nightlies — E2E, tap-smoke and, since
2026-09-15, Typecheck + Vitest; Static guards has been nightly too since 2026-10-09 and
keys on `github.event_name != 'pull_request' && github.ref == 'refs/heads/main'`, so a
manual dispatch on main counts and one on a branch cannot file or close the issue) that
opens a tracking issue via `broken-main-issue.yml`. Detection, not prevention — the
failures that reach main are usually "it landed green and surfaced days later".

**How you find out (fixed 2026-09-07).** The issue @-mentions and is assigned
to the repo owner, so GitHub emails them under "Participating" — on by default,
independent of Watch settings. Each workflow files under its **own label**
(`broken-main:checks`, `broken-main:e2e`, `broken-main:tap-smoke`,
`broken-main:embed-probe`, `broken-main:static-guards`, `broken-main:migration-replay`, `definer-drift`, and `time-bomb` for the clock-ahead nightly, which is a warning rather than a red main), and a final step in each guard
job (`.github/actions/clear-broken-main`) **closes that issue the next time the
workflow is green on main**. So a new breakage is a new issue and a new email.
Before this, everything shared one `broken-main` label and nothing ever closed
the issue: #780 stayed open from 2026-08-06 and absorbed 63 tripwire comments,
none of which notified anyone. The clear is a composite-action *step*, not a
reusable-workflow *job*, because a job is a runner boot billed as a rounded-up
minute on every green merge.

### 🚨 The nightlies fire roughly 2.5 hours LATE — never assert one by wall clock

GitHub's `schedule` trigger is best-effort, not a guarantee, and on this repo it
is *systematically* late by hours rather than minutes. Nominal vs. actual start,
`e2e.yml` (`cron: '0 18 * * *'`, so nominally 18:00 UTC), nine consecutive
scheduled runs:

| Date (2026) | Actual start (UTC) | Lag |
|---|---|---|
| 09-07 | 21:01 | 3h01m |
| 09-08 | 20:35 | 2h35m |
| 09-09 | 20:18 | 2h18m |
| 09-10 | 20:20 | 2h20m |
| 09-11 | 20:20 | 2h20m |
| 09-12 | 20:03 | 2h03m |
| 09-13 | 20:09 | 2h09m |
| 09-14 | 21:19 | 3h19m |
| 09-15 | 20:46 | 2h46m |

Mean ~2h32m, never under 2h. The other two nightlies drift by the same amount on
the same nights — 09-15 was 20:21Z `checks` (nominal 17:30Z), 20:46Z `e2e`
(18:00Z), 21:33Z `tap-smoke` (18:30Z) — so the **relative order and the stagger
survive**; what does not survive is the absolute time. Design a new nightly
around the ordering, not around "it will have run by 02:30 Manila".

**How to assert a nightly ran.** Ask GitHub what fired, never the clock:

```sh
gh run list --workflow=e2e.yml --event schedule --limit 5 \
  --json createdAt,conclusion,headSha
```

Without `--event schedule` the list is dominated by `pull_request` and
`workflow_dispatch` runs, and "the nightly is green" quietly becomes a statement
about somebody's label. A same-day window computed from the cron expression is
the other trap: at 02:30 Manila the run that was due at 02:00 has usually not
started, so a checker written that way reports "the nightly did not run" every
single night and is ignored within a week.

#### The lag punched a hole in the nightly `decide` check — widened to 26h on 2026-09-16

Each nightly's `decide` step asks "has `main` moved since *now* minus N hours?".
With the cron on time, N = 24 tiles perfectly. With the cron late *by a varying
amount*, consecutive nightlies are **not** 24h apart — and whenever the gap
exceeds 24h, the excess is a window no nightly ever looks at. Measured over the
eight gaps above, **four exceeded 24h**:

| Gap | Length | Uncovered |
|---|---|---|
| 09-09 → 09-10 | 24h02m | 2 min |
| 09-10 → 09-11 | 24h00m | 0 min |
| 09-12 → 09-13 | 24h06m | 6 min |
| 09-13 → 09-14 | **25h10m** | **70 min** |

A commit landing in one of those windows is after the previous run and before
this run's cut-off: **no nightly typecheck, no nightly E2E, no nightly
tap-smoke** — and `decide` prints `main has not moved`, which reads exactly like
a healthy skip. Latent so far (checked: no commit has landed in one of them
yet), but it fails silently and in the direction that costs coverage.

The window is now **26h** in all three `decide` steps. The asymmetry is the
whole argument: too wide costs one nightly re-run of a tip that was already
green; too narrow costs silent zero coverage. Widen it again if the observed lag
variance ever exceeds ~2h. **Any new nightly gets the same treatment — a
lookback measured from run time must exceed the cron period by the worst
expected lag variance, never equal it.**

#### The quiet-main skip never hides a red main

`#1551` ("main is red: E2E") stayed open 2026-10-20 → 10-28 while every nightly
printed `main has not moved` and concluded `success`: the skip looked only at
commits, so a red tip that nobody touched was never re-run. A **scheduled** run of
`e2e.yml`, `checks.yml`, `tap-target-smoke.yml` or `embed-probe.yml` now skips only when BOTH
lookups succeed and say so — no commit on `main` in the window AND no open issue
carrying that workflow's own tripwire label (`broken-main:e2e`,
`broken-main:checks`, `broken-main:tap-smoke`, `broken-main:embed-probe`; `gh api
"repos/$REPO/issues?state=open&labels=<label>&per_page=1" --jq length`, inline in
each decide step — those jobs have no checkout for a shared script). **Any lookup
error runs the suite** (fail open). The next green run's `clear-broken-main` step
closes the issue, so the re-runs stop by themselves. The decide jobs hold
`issues: read` (so do `checks.yml`'s shards; its aggregator holds `issues: write` for the clear step). PR, label and
dispatch behaviour is unchanged. Guarded by
`scripts/__tests__/nightly-decide-broken-main.test.ts`, which runs each real
decide script under bash with a stub `gh`. **Any new nightly with a quiet-main
skip needs the same second lookup.**

---

## Merge queue

GitHub's merge queue (trial, 2026-11) tests each merge on its own temporary
commit (the PR's change on top of the PRs ahead of it) before `main` moves. It is
switched on by the owner (see "On, off and rollback" below). Queue off, every rule
above applies unchanged. The queue mode of `npm run merge` exists only when GitHub
says the PR's base requires a queue (`isMergeQueueEnabled`), never from a config
flag; an unreadable answer refuses, it never falls back to a direct merge.

### What runs on `merge_group`, and why the names match

A required check that never reports on the queue commit leaves the group waiting
on "Expected" forever, so every required name reports there under the SAME name
it has on a PR:

| Required name | Workflow | On the queue commit |
|---|---|---|
| `Typecheck + Vitest` | `checks.yml` | `merge_group` trigger. `unit` and `checks` run on it, never skipped as a draft. The docs-only question is answered by the default branch's `ci-changed-files.mjs --git BASE HEAD` and classifier, with the queue commit checked out as data only (`.queue-src/`). An unreadable diff answers `run=true`. |
| `Static guards` | `static-guards.yml` | `merge_group` trigger, no `if:`. The tripwire and its clear key on `refs/heads/main`, which a queue ref is not, so a queue run never speaks for `main`. |
| `Queue gate` | `queue-gate.yml` | the aggregator below. |
| `Test integrity`, `Hard-stop scan`, `Cross-model review` | `queue-intake.yml` + `queue-guards.yml` | commit **statuses** posted by `queue-guards.yml` (see "Trust model"). |
| `Vercel` | Vercel | posts its own status on the queue commit (observed in the spike). |

`queue-intake.yml` is one 2-minute job that exists only so `workflow_run` has a
run to follow. It carries no check.

Two traps on a queue commit:

- `github.ref` is the queue ref (`gh-readonly-queue/...`), and it is NOT unique per
  queue commit, and a rebuilt group's ref differs from its predecessor's (the name
  embeds the predecessor group's sha), so a concurrency key never links a group to
  the one it replaced: a superseded group's runs are NOT cancelled by the
  concurrency key (measured 2026-12-09 and 2026-12-10). `Queue sweep` below does it.
  Nothing may be keyed by the queue ref: caches and artifacts are keyed by sha.
- The SQL-arms pass lookup (`sql-arms-pass`) runs only on `pull_request`. On
  `merge_group` it is skipped, so all shards run.

### `Queue gate` (`queue-gate.yml`)

The four gated workflows (`migration-replay`, `embed-probe`, `datetime-webkit`,
`e2e`) are path- or label-conditional, so none of them can be a required check.
The queue requires ONE name, `Queue gate` (job `gate`, `always()`), which always
reports.

| Event | What it does |
|---|---|
| `pull_request` | reports `success`, so the PR carries the required context and can be queued at all (a PR without it is never queued: auto-merge waits), **unless the PR head is the tip of a `gh-readonly-queue/*` ref**: then it fails with "PR head is a merge-queue commit" (one paged read of `git/matching-refs/heads/gh-readonly-queue/`; a read error fails too, re-run the job). PR-level obligations and failed checks stay with `npm run merge` and the merge audit. |
| `merge_group` | `decide` works out what the queue commit owes; the owed workflows run as reusable workflows on the queue commit's sha; `gate` applies the verdict. |
| `workflow_call` | only `queue-gate-acceptance.yml` calls it. There is no `workflow_dispatch` here on purpose. |

`decide` (`scripts/queue-gate-decide.mjs`) lists the changed files with
`scripts/ci-changed-files.mjs --git BASE HEAD` and asks `expectedFor` what each
gated workflow owes. An unreadable or truncated list prints `__ALL__` and
replay, embed and webkit are all owed. It never reads as "nothing changed".

**The E2E rule.** E2E is owed when any member PR carries the `run-e2e` label, or
when the members could not be read. It is label only, never path based (owner
decision 2026-11-09): path-based E2E would let one stale test on `main` knock every
group out of the queue.

`gate` (`scripts/queue-gate-verdict.mjs`) fails unless all of these hold. Every
unreadable input is a failure:

- `decide` succeeded;
- every owed job succeeded and reported testing exactly `merge_group.head_sha`
  (`tested_sha`, which each callee outputs from its own checkout);
- every job that was not owed was skipped;
- no member PR head has a failed or cancelled non-advisory check, the same
  predicate `npm run merge` applies (advisory failures are listed, not failing);
- every member is accounted for by what it is NOW. A member still **live** in the
  queue needs every pipeline-guard status (`Test integrity`, `Hard-stop scan`,
  and `Cross-model review` when present) verified `success`: a dropped
  (provenance failed), failed, pending or missing guard fails that member, named.
  A member that **merged at its own queue commit** (PR `MERGED`, merge commit equal
  to the entry's recorded queue commit, that commit on the default branch: the rule
  the poster applies in its end-of-run publish check, `recheckManifest`) is settled
  and skipped, whether or not its entry has left the queue yet (the Queue gate reads
  the PR of a still-listed member other than the top entry; an unreadable or
  unmerged one stays live, eaglewatch#1771), so a stacked group still passes after
  its predecessor merged. The poster's evaluate phase (`memberStanding`) settles
  such a predecessor the same way, listed or not: its guard read and its
  `needs-human` / `pipeline-blocked` / unreadable-labels blocker are skipped. The
  top entry is never settled, and a `pipeline-pause` / `pipeline-rollback` issue
  still fails the group through the top entry. Anything else
  (removed, merged at another commit, re-queued, unreadable) fails. A live member
  whose guards cannot be verified, or a departed one not yet reported merged, gets
  one re-read of the queue and its PR before it fails (a predecessor can merge
  between the queue read and the guard read); only "now settled" saves it;
- no member gained `needs-human` / `pipeline-blocked`, and no `pipeline-pause` /
  `pipeline-rollback` issue is open. This is read again at the END of the group
  run, because the poster looks at it only at the start.

The callees take `sha` as a `workflow_call` input and check it out for execution.
`secrets: inherit` is NOT used: none of the callees reads a secret, and
`lint:runner-policy` forbids it into managed-runner callees. The permissions in
`queue-gate.yml` are a ceiling for the called jobs.

### Queue sweep (`queue-sweep.yml`, issue #3367)

**What it stops.** When GitHub ejects a PR from the queue it deletes the doomed
groups' `gh-readonly-queue/...` refs and rebuilds the entries behind it, but it does
NOT cancel the old groups' workflow runs. They burn CI minutes to their end: about
150 Ubicloud minutes per zombie group, 45% of it after the ejection (2026-12-10
Incident A: #3465 went red and was ejected 11:42:20; #3466 and #3445's old groups ran
6 and 15 minutes more; 2026-12-09: 6 groups). Every group now starts one sweeper
(`Queue sweep`, a job of its own file, never required, never aggregated, `continue-on-error`).
It cancels the still-running OLDER groups of ITS OWN PR, and only on proof that its own live group
replaced them. It never touches another PR's runs. (Not the `P queue-sweep`
LaunchAgent, which carries merge jobs; this one cancels CI runs.)

**A wrong cancel** removes the PR from the queue and spends its one automatic re-queue
(`mayRequeue`); the owner then says "merge" again, which queues it afresh and resets the budget.
It can never merge anything or turn a red green. So every ambiguity skips.

**Modes** (repository variables; unset = the job is skipped, no billed minute):

| Variable | Values | Meaning |
|---|---|---|
| `QUEUE_SWEEP` | unset / `off` | nothing runs |
| | `dry` | reads and reports (`would-cancel`), never cancels |
| | `on` | cancels, at most `QUEUE_SWEEP_LIMIT` distinct old groups per sweep |
| `QUEUE_SWEEP_TARGET` | `<run_id>:<attempt>` | honoured under `dry` only: the ONE run it names is cancelled when every rule passes for it; every other eligible run is only reported. Ignored under `on`. |
| `QUEUE_SWEEP_LIMIT` | integer | unset = 1 group, at most 10 (also a cap of 12 runs per sweep) |

`dry` runs the SAME final reads as `on` and stops right before the POST, so `would-cancel` means exactly what `on` would do for the groups within `QUEUE_SWEEP_LIMIT`; a proven group past the limit is reported `beyond-limit` instead (`on` acts on it in a later sweep).

**Ordering rests on the self-liveness gate.** A sweeper whose own group is gone is itself
a zombie and cancels nothing (`self-superseded`). Its own ref + sha must be the live group
of its PR's entry at the start AND, read directly (`git/ref/heads/<own ref>` == its sha, plus the
GraphQL entry with the same entry id and PR head), immediately before EACH cancel. A run's
`created_at` is NOT a clock (GitHub creates a group's runs up to ~2 minutes late and out of
group order, even for dead groups); it is only an extra skip (a run created at or after the sweeper's own).

**Proofs** (all must hold for a candidate group sha; the first miss skips the whole sha and names the rule, `skipped-unproven`):

| | Proof | Skips when |
|---|---|---|
| P1 | no queue entry has it as `headCommit` and no queue ref tip carries it | live (or a reused sha) |
| P2 | `compare/<sha>...<default>` is `behind` / `diverged` (three-way) | on the default branch (`identical` / `ahead`) or unreadable |
| P3 | the PR's newest queue-timeline event is ADDED and the timeline is whole | it was removed after the newest add; truncated; a tie |
| P4 | the sha is the `beforeCommit` of no removal event | it is the removed (failed) group itself |
| P5 | the group commit's committer date EQUALS the live entry's ADDED time | the group of an EARLIER entry of the same PR (removed and re-added: #3482 and #3483, 2026-12-10) |

Candidates are runs of the sweeper's own PR only (`pr-<N>` in the run's `head_branch`, canonicalised to
the short `gh-readonly-queue/<default>/pr-<N>-<40 hex>`; null, non-grammar, other-base, 39-hex or
uppercase shas are ineligible). **No jump-to-front while the sweep is on:** a cancelled group's sha can
recur (group commits are deterministic), and the sweeper warns when its own sha already has completed
required checks older than its run.

**Quota.** The Actions token has 1,000 calls per hour per repository. The sweeper needs 200 REST calls and 100 GraphQL points left to
start (the sweep's and the gate's queue reads spend the separate GraphQL bucket), re-reads both budgets before the cancel loop and needs its own worst case, multiplied by the number of live groups (an ejection rebuilds every follower at once, so each follower's sweeper may be running), plus a 150-call / 50-point reserve
for the live group's `Queue gate` (which fails closed on unreadable reads). Every `gh` call has a 30 s timeout. Confirmation polls once per
sha per round (`runs?head_sha=`, 5 s, 12 rounds), counted in that budget. It has an internal deadline
(210 s, summary written as it goes) inside a 5-minute job timeout; the checkout and the sweep step are both `continue-on-error`, so neither a failed checkout nor a broken sweeper adds a red check to the group's sha.

**Summary** (every sweep): runs listed, candidates, kept-live (`kept-live:own`, `kept-live:other-pr`,
`kept-live:in-queue`), ineligible, skipped-unproven per rule, unreadable, would-cancel,
`completed-before-post`, `cancel-accepted`, `cancel-confirmed`, `terminal-not-cancelled`,
`cancel-pending-at-deadline`, `cancel-refused`. The checklist equation reconciles only the accepted
requests against their own outcomes: accepted = confirmed + terminal-not-cancelled + pending.
A `::warning::` is printed when anything was unreadable or refused, so a broken sweeper is not mistaken
for a quiet queue.

**Rollout (each live step is an owner go).**

1. **Merge inert**: `QUEUE_SWEEP` unset.
2. **Dry** (`gh variable set QUEUE_SWEEP --body dry`). Pass needs ALL of: (i) a NONEMPTY sample: at least 3
   `would-cancel` lines over at least 2 working days, at least one with a **confirmed invalidation** (the
   PR's timeline shows no removal of the entry other than its final `MERGED` one, and that `merged`/`MERGED` event's `beforeCommit` is NOT the
   candidate sha; a merge on a "different sha" alone is not proof); (ii) a **known-live negative control**:
   the summary lists every other in-progress run as `kept-live:*`, and every run whose sha is a live entry's
   `headCommit` shows `kept-live`, none as `would-cancel`; (iii) a **timeline** per sample (add time, each
   group's sha and committer date, the ejection, the sweeper's start, the replacement's start). A
   `would-cancel` on a live sha, or on an entry later removed, = stop and fix. An empty sample is NOT a pass.
3. **Target trial** (still `dry`): stage a queue of at least 2 PRs whose FIRST has a deliberately failing test
   (throwaway branches, the owner's choice). Read the follower's old `checks.yml` run id and attempt
   (`gh run list --branch gh-readonly-queue/main/pr-<N>-<sha> --json databaseId,attempt`), set
   `QUEUE_SWEEP_TARGET=<run_id>:<attempt>` BEFORE the first PR is ejected; only that one run is cancelled,
   by the sweeper of the follower's rebuilt group. Checklist (evidence in the thread):
   - the OLD attempt stops (`gh run view <id> --json status,conclusion,attempt`: completed / cancelled, same attempt);
   - the REPLACEMENT's required checks report on ITS sha (`Typecheck + Vitest`, `Static guards`, `Queue gate`
     each a success on the new commit) and the individual jobs inside `Queue gate` are checked
     (`actions/runs/<id>/jobs`), because `Queue gate` runs `always()` and can be green or red for unrelated reasons;
   - the FOLLOWER has no `removed_from_merge_queue` event other than its final one with reason `MERGED` (a successful queue merge records that one), and no automatic re-queue (budget untouched);
   - the PREDECESSOR (the ejected PR) keeps its failure attribution: removal reason and `beforeCommit` unchanged,
     its own failed group's checks still red on its sha;
   - the summary's accounting reconciles (see above).
   Any miss: `gh variable set QUEUE_SWEEP --body off` and report. Then clear `QUEUE_SWEEP_TARGET`.
4. **Broad**: `gh variable set QUEUE_SWEEP --body on` (a separate owner go; `QUEUE_SWEEP_LIMIT` 1, then 5).
   Watch the summaries for 2 weeks.

**Rollback**: `gh variable set QUEUE_SWEEP --body off` (instant, no PR; stops FUTURE sweeps only: an accepted
cancel cannot be undone). Reverting the PR also works. **Recovery** of a PR removed by a wrong cancel: read its
timeline (`removed_from_merge_queue`, reason, `beforeCommit`), then the owner says "merge" for it again.

**Trust.** `queue-sweep.yml` is the ONLY workflow with `actions: write` besides `prod-smoke.yml`'s artifact
delete, and it is its own file because the acceptance caller grants only `actions: read`, a ceiling for every
nested job of `queue-gate.yml`. Lint direction 12d pins: `merge_group` only; one job `sweep`; the exact
`if: github.event_name == 'merge_group' && (vars.QUEUE_SWEEP == 'dry' || vars.QUEUE_SWEEP == 'on')`;
job permissions exactly `contents: read`, `pull-requests: read`, `actions: write`; workflow permissions
`contents: read`; timeout at most 5 minutes; a `continue-on-error` sweep step; every checkout sparse, of the default
branch, with no persisted credentials; the sweep step's `env:` (including `QUEUE_SWEEP_TARGET`); nothing in
`queue-gate.yml` needs or calls it; and `actions: write` in no other workflow. Direction 11 exempts the job by a
registered entry beside `Queue intake`'s (a `NON_GATING_JOBS` entry does not work for a file with no required job).
Like the other queue workflows it runs AT the queue commit (Residual 2): `queue-sweep.yml` is on the merge audit's
watched list, and `scripts/queue-sweep.mjs` and `scripts/queue-gate-*.mjs` are hard-stop paths. The script
reads the default branch (`scripts/queue-sweep.mjs` + `scripts/pipeline/lib/queue-members.mjs` only) and owns its
ref read. Cost: about 1 hosted minute per group while on.

### Acceptance (`queue-gate-acceptance.yml`)

Proves `queue-gate.yml` end to end on any two shas without a queue. It is never a
required check. Its caller job is named `Acceptance`, so the nested checks read
`Acceptance / Queue gate`, `Acceptance / replay / Replay from zero` and so on,
never exactly `Queue gate`. The merge audit refuses any required check on a queue
commit whose run is not a `merge_group` run of `queue-gate.yml` with `head_sha`
equal to the queue commit.

| Route | Needs | Notes |
|---|---|---|
| `pull_request` labelled `queue-acceptance` | a READY (non-draft) PR (the gated workflows skip draft events) | base and head are the PR's; no members, no E2E; replay, embed and webkit run whatever the diff (`force_all`). Lets the PR that introduces these workflows prove them before it merges. |
| `workflow_dispatch` (inputs base / head / members / e2e) | the workflow file on the default branch | serves later checks on any two shas. Dispatch from a BRANCH, never `main`: the callees' broken-main tripwire and clear fire on a non-PR run on `main`, so a deliberately failing run would file an issue. |

With `members: []` the verdict applies only the job rules and says "acceptance:
no members".

A second job, `Acceptance / probe queue tips`, runs the `pull_request` route of the
verdict script once under the Actions token (`contents: read`). It proves the live
`git/matching-refs/heads/gh-readonly-queue/` read that `Queue gate` does on every PR.
It runs only when the label is (re)applied or on dispatch, never on a push. So after
the LAST push to a PR that changes the queue scripts, remove and re-add
`queue-acceptance` and check the probe prints `Queue gate (pull_request): ok`.

**The trusted-checkout rule.** On `merge_group` GitHub runs the workflow files AT
the queue commit, so a queued PR could edit them. What it must not be able to do
is rewrite the code that decides. `decide` and `gate` run
`scripts/queue-gate-*.mjs`, `ci-changed-files.mjs` and everything they import
(`scripts/lib/`, `scripts/pipeline/`) from a sparse checkout of the DEFAULT
BRANCH, never from the queue commit. The queue commit is read only as data (the
path list). `checks.yml` does the same for its docs-only classifier. An acceptance
run takes its scripts from the workflow's own sha instead, so the PR that
introduces them can be proven before it merges.

### Trust model and enforcement boundary

- **Preventive, automated path.** Sessions cannot enqueue directly: the guard's
  GraphQL allowlist refuses `enqueuePullRequest` and `enablePullRequestAutoMerge`
  (on a queue branch that IS an enqueue), and `gh pr merge` needs the owner-go
  record for that head. `P merge` spawns `gh` itself and is not inspected by the
  hook, so low-risk auto-merge through `P merge` is unaffected. The only automated
  enqueue is `P merge`, which verifies every guard status's provenance on the PR
  head before enqueueing, as `npm run merge` does before merging. On the queue
  commit the pipeline's poster is the only producer it trusts: it runs the default
  branch's copy (`workflow_run`), derives the members from GitHub's queue-entry
  records, and attaches a run-owned `queue-verdict_v1_<queue sha>_...` artifact.
- **What GitHub itself enforces on a queue commit:** only the context name and the
  app (`github-actions`, 15368). So a workflow INSIDE a queued PR could post a fake
  green on the queue commit.
- **Detective.** The merge audit accepts a queue merge only with a `queue-verdict`
  artifact from a `queue-guards.yml` run on `main` that names the queue commit, the
  PR and its exact head, with statuses created before `merged_at`.
- **Tripwires, not boundaries:** lint direction 10 (who may request
  `statuses: write`), direction 12d (who may request `actions: write`, and the shape of
  `queue-sweep.yml`, the one job that can cancel runs) and the hard-stop rule on `.github/workflows/**`.

**Residual 1.** A workflow change inside an owner-approved PR, or the owner
clicking "Merge when ready" on an unverified PR in GitHub's UI, can put a fake
green on the queue commit. The PR already passed `P merge`'s provenance check, and
a workflow change needs the owner's hard-stop approval. It is the same residual as
today's UI "Squash and merge" (GitHub accepts spoofable statuses there too). The
merge audit detects it afterwards.

**Residual 2.** On `merge_group` GitHub runs the workflow files at the queue
commit, so a queued PR that edits `queue-gate.yml`, `checks.yml`, `static-guards.yml` or one of the workflows
`Queue gate` calls (`migration-replay.yml`, `embed-probe.yml`,
`datetime-webkit.yml`, `e2e.yml`), `queue-intake.yml` or `queue-sweep.yml` changes what its own group
runs (the sweep file also holds the cancel token). "Scripts from the default
branch" does not cover the YAML. This is the same class as today's PR-controlled
`pull_request` workflows: guarded by the hard-stop rule and the owner's approval.
**The audit warns when any of those files differ between the queue commit and its first
parent. Read that warning: it is the signal for Residual 2.**

**Residual 3.** The `pull_request` route of `Queue gate` refuses a PR head that is
the tip of a `gh-readonly-queue/*` ref. That closes only the no-edit route: a PR
opened at a queue commit's sha against `main` (or any base whose workflow files are
unchanged) cannot put a green `Queue gate` there. It does NOT close the side-base
route. On `pull_request` GitHub runs the workflow YAML from the PR's merge commit, so
a PR opened from a queue commit into a SIDE base branch whose `queue-gate.yml` (or
`checks.yml` / `static-guards.yml`) was edited runs the attacker's YAML, which can
skip the tip check and report a green `Queue gate` (or `Typecheck + Vitest` /
`Static guards`) on the queue commit's sha. Such a PR never targets `main`, so no
hard-stop scan or owner approval is involved. This is **detective only**: the merge
audit refuses any required check on a queue commit that is not a `merge_group` run of
the registered workflow. H1 closes it only if H1 also covers these three check runs
(below). (One
bootstrap exception to the tip check: the PR that first introduces
`scripts/queue-gate-verdict.mjs` runs on a default branch that does not have it yet,
and the step warns and passes. `merge_group` and acceptance runs never do.)

The owner accepted Residuals 1 and 2 until **H1** (2026-11-09). Residual 3 was found
in review on 2026-11-10; the owner accepted it until **H1** the same day (detective only
through the merge audit; H1 must also pin the three check runs below). **H1** is a dedicated GitHub App identity for the guard statuses,
about a week after the queue is on (not part of this work). Its key would live in an
environment restricted to `main`, so `pull_request_target` and `workflow_run` jobs
could use it and `pull_request` / `merge_group` jobs could not, and the required
contexts would be pinned to that App id. To close Residual 3 as well, H1 must also
pin `Queue gate`, `Typecheck + Vitest` and `Static guards` to the App: a
default-branch `workflow_run` job relays each `merge_group` verdict as an App-posted
context. Until that part ships, Residual 3 stays open and the guard contexts are not
unforgeable by PR code at GitHub's level.

### Who carries a queued PR to its end

1. `P merge` jobs. `npm run merge` is the repo's `merge.command`, which
   claude-pipeline runs as the enqueuer. In queue mode it judges the checks, then
   enqueues the pinned head (`expectedHeadOid`) instead of merging it. Stale checks
   are not a block (the queue tests the merge itself) and the branch is never
   updated. An already queued or merged PR is reported, never enqueued twice. The
   job keeps watching (polls at least every 90 s) and is relaunched until the PR is
   merged or removed.
2. `P queue-sweep`, every 10 minutes (LaunchAgent
   `com.claude-pipeline.queue-sweep`), for any record whose job died. It exits at
   once when no record is live.

Stop conditions (`needs-human`, `pipeline-blocked`, an open `pipeline-pause` /
`pipeline-rollback` issue) dequeue a queued PR with confirmation. They are checked
when the group starts, again by `Queue gate` at the end of the group run, and by
the watcher while a job lives. **The one gap:** a stop condition set after the
group went green and before GitHub merged. A live watcher polls every 90 s and
usually catches it. Otherwise the sweep reports the PR as merged under a veto.

`npm run merge-hold` steps aside in queue mode: the queue serialises merges, so
`npm run merge` does not check merge-holds, and the CLI says "merge queue on: holds
are not used" instead of labelling the PR. Releasing a stale label still works.

### On, off and rollback

Both are owner scripts (protection and rulesets are owner-only), written in Phase
D of the plan:

- `~/claude-notes/plans/merge-queue/phase-d-enable.sh` first saves the current
  protection and rulesets to `phase-d-before.json`, adds `Queue gate` (app 15368)
  to the classic required checks, and creates the `merge-queue` ruleset (squash,
  group ALLGREEN, 1 to 5 entries, build up to 5, wait 5 min, check timeout 60
  min). Before running it, every open non-draft PR needs a `Queue gate` check on
  its head (`P update-branch --pr N`).
- `~/claude-notes/plans/merge-queue/phase-d-rollback.sh` deletes the ruleset and
  restores the saved protection exactly, including `Vercel` if it was removed.

With the queue off, `npm run merge` merges directly again, **but two coverage cuts that
lean on the queue must be put back in the same change** (both were removed 2026-11-11
because the queue re-tests the tree that lands): (1) the `synchronize` arm of the
`decide` gate in `e2e.yml` (without it a `run-e2e` PR gets no E2E on any head after
its first run, and the branch-update push that direct-mode `npm run merge` forces for
freshness cancels a suite in flight and starts none, so a high-risk PR can merge with no
E2E verdict on the merged head); (2) the `push: branches: [main]` trigger of
`migration-replay.yml` (without it no post-merge replay runs on `main` until Monday's
schedule). Rolling the queue back = `phase-d-rollback.sh --apply` AND a PR restoring
those two triggers.

**Status as of 2026-11-10: ON (since ~07:45 UTC).** The owner ran
`phase-d-enable.sh --apply`; GitHub reported the `main` queue as squash, group
ALLGREEN, 1 to 5 entries, build up to 5, wait 5 min, check timeout 60 min, with 7
required checks including `Queue gate` (app 15368). The saved pre-change state is
`phase-d-before.json`; the undo is the owner running `phase-d-rollback.sh --apply`
(then update this line). This line is a dated observation: the live answer is
GitHub's, and `npm run merge-hold -- --status <pr>` prints `merge queue on: holds
are not used` only while GitHub says `main` requires a queue.

**Open PRs from before the switch.** A PR opened before the queue workflows
reached `main` (#1767) can keep a stale GitHub test merge (`refs/pull/N/merge`)
that has no `queue-gate.yml`, so no `Queue gate` check ever appears on it, even
after toggling draft → ready or a mergeability recompute. Such a PR needs one
catch-up: `P update-branch --pr N` from that PR's own worktree, a base-only
review round, `P review-complete`, then a fresh merge ask. A PR that conflicts
with `main` is resolved by its own session first; the queue changes nothing
there.

**`.claude/merge-queue-aware`** names the first `main` commit whose merge script
knows the queue (4a82f1180, this repository's imported first commit; the sha
lives in the file itself). In the original repository an older `npm run
merge` read the queue's "queued" as "merged" and deleted the branch, so GitHub
closed the PR (2026-11-10). Here a branch made from this repository's
`main` already contains that commit, so that cannot happen. claude-pipeline
(from ianjamila/claude-pipeline#242) reads the file from `main` through GitHub and
refuses a queue-mode `P merge` whose branch does not contain that commit
(`queue-branch-predates-switch`), which here means the branch lacks the imported
first commit (for example, it was made from another history); a missing or
unreadable file refuses too. `P update-branch` cannot help such a branch: GitHub
will not merge histories with no common commit. The remedy is a new branch made
from this repository's `main` with the commits cherry-picked onto it. The file
had to reach `main` before that pipeline version was installed.

---

## Keeping the bill down

The Actions allowance is the binding constraint on this repo (private, so every
minute past the plan's included quota is billed; it ran out outright on
2026-08-17 and 08-26). Measured 2026-09-04 → 09-07, before the changes below:
~930 runner-minutes in three days, more than half of it post-merge runs on
`main`, a quarter of it E2E alone. What now keeps it down, and what that costs:

| Lever | Saves | Costs |
|---|---|---|
| E2E nightly instead of per merge | ~25% of all minutes | a browser-only regression shows up next morning, not in 30 min |
| Typecheck + Vitest in one job (until 2026-11-03; then 2 Vitest shards + aggregator, with tsc + lints on a third concurrent leg from 2026-11-04) | one `npm ci` + runner boot per push (~2.5–3 min) | the verdicts (tsc, react-hooks lint, Vitest) share one required check name; the leg names say which is red. Sharding (contended runs reached 23–27 min of the 30-min cap) re-buys runner boots (~1 Ubicloud minute each) and an aggregator (~1 hosted minute) for ~half the wall time |
| Heavy workflows skip **draft** PRs | every push while iterating | nothing, if PRs are opened as drafts (`gh pr create --draft`) and `npm run merge` marks them ready |
| `Typecheck + Vitest` skips **docs-only** PRs at step level (2026-10-06; moved from a separate `decide` job into the job's first steps 2026-10-07) | `npm ci` + the whole suite on a PR that touches only `docs/` / `*.md` (not `CLAUDE.md`) | ~20s of classification on every non-draft PR, no extra runner. The separate `decide` job it replaced cost ~320 billed min/month to save the suite on 2 of 252 merged PRs. It replaces the `paths:` filter, which a required check cannot have |
| Review + tap-smoke once per PR, not per push | ~15% | later revisions need an explicit re-run |

Re-measured 2026-09-08 → 09-15, per job and rounded up to the minute the way
GitHub bills: **2,575 minutes in one week** (943 runs), against a Free-plan
allowance of 2,000 a *month*. A quarter of it was the post-merge Typecheck +
Vitest run, all 65 of them green. Hence the second round:

| Lever (2026-09-15) | Saves | Costs |
|---|---|---|
| Typecheck + Vitest nightly instead of per merge | ~25% (627 min/week) | two PRs that are each green alone and red together surface next morning, not in 10 min — since 2026-09-30 only when one of them went around `npm run merge`, which now refuses checks that tested an older main |
| Claude review only on the `run-review` label | ~10% (245) | a PR nobody labels is not reviewed by the bot |
| Migration replay skips drafts | ~5% (est. 120) | nothing, given draft-first PRs |
| Tap-smoke's automatic path via `on.pull_request.paths` instead of a decide job | ~3% (73 one-minute jobs) | a second workflow file |
| `@testing-library/jest-dom` only in the `dom` Vitest project | ~8% of every Vitest run (setup 25s → 2.5s locally) | a `*.test.ts` that wants a DOM matcher imports jest-dom itself |

Third round, 2026-10-09 (measured over the previous month of billed minutes):

| Lever (2026-10-09) | Saves | Costs |
|---|---|---|
| `npm run merge` brings a **behind draft** up to date *before* `gh pr ready` | ~633 min/month — the full checks no longer run twice (once on the stale head, again after the loop's update) | none for the common case; not done under `--no-update`, `--expect-head`, or a final-head approval (`needs-human` + `human-approved`, a per-sha receipt an update would void), where the old order stands |
| WebKit parity skips **macOS** on a dependency PR that leaves Playwright alone (`package.json` out of the paths; lockfile judged by content) | ~2–3 macOS min (~10× Linux) per dependency PR; 0 of 29 in a month changed Playwright | two ~1-minute Linux jobs (decide + reporter) on every PR that triggers the workflow; a Playwright bump hidden somewhere other than the lockfile's three packages would not be re-proven |
| Static guards **nightly on main** instead of every push to main | ~280 min/month | a guard break that lands around the PR run (direct push, or two PRs green alone and red together) shows up next night, not in minutes |

Still on the table, deliberately not taken: running only the tests related to
the changed files on PRs (`vitest --changed`) with the full suite nightly —
the PR-side run is the last big item (~700 min/week), but that is a coverage
trade, not a cost cut. `--no-isolate` was measured too (4× faster) and 47
test files fail under it through shared module state.

Fourth round, 2026-11-11, once the merge queue re-tests every PR on top of
`main` before it lands (`Queue gate`, see "Merge queue" above). Measured the
same day on GitHub-hosted runners: **~5,500 billed minutes/day (~$33/day)**,
against the ~$300/month Enterprise credit ≈ 50,000 Linux minutes ≈ 1,670/day.
Two re-runs of work the queue now does anyway were removed:

| Lever (2026-11-11) | Saves | Costs |
|---|---|---|
| E2E runs once per `run-e2e` opt-in (label added, or labelled PR marked ready), not on every push to a labelled PR | one ~19-min suite per later push on a labelled PR | the PR itself carries no E2E verdict for its last push; `Queue gate` runs E2E for any queued group with a labelled member, so a red still blocks the merge. A push cancels a suite in flight on the stale head (`synchronize` stays in the trigger list for that alone; its jobs skip, ~0 billed). The pipeline's own flow (`ci.e2e_label`: label added just before `gh pr ready`) still gets its one run, at ready |
| No post-merge push replay of `migration-replay.yml` (the `push: branches: [main]` trigger of 2026-10-14) | a ~3-min replay plus the eight SQL-arms shards per merge that touches a migration or SQL-arms input | none for the tree: the queue ran the same workflow on the exact tree that landed. The weekly Monday `schedule` on `main` (and its `broken-main:migration-replay` tripwire) stays as the backstop for drift no tree check sees |

**Fifth round, 2026-11-17** (owner decision; it reverses the 2026-11-11 "hosted first" rule above): the four routed groups
(CHECKS, LIGHT, DB, BROWSER) stay on Ubicloud all month, so the $300/month Enterprise credit covers the jobs that must stay
on GitHub-hosted runners (secret-bearing jobs, Claude review, definer drift, WebKit macOS parity, pipeline-guards, the small
`gh`-only jobs and DRMed): about 1,100 minutes a day, about $6.6 a day, so a normal month ends near $220 of the $300.
Net cost is about $50–110 a month (±30%: Ubicloud rent plus any overage). `ci:allowance` is now a watchdog that keeps the
groups on Ubicloud and warns when the credit is projected to run out (see "Runners", "The watchdog").

Sixth round, 2026-12-02, the `dom` Vitest project (the jsdom files, about a third of
each CI shard) moved from one fresh fork per file to `pool: 'vmForks'`: a long-lived worker
with a fresh vm context and jsdom window per file. The node project stays on
forks, and `--no-isolate` stays rejected (above: 47 files fail under it).

| Lever (2026-12-02) | Saves | Costs |
|---|---|---|
| `dom` project on `vmForks` (`vitest.config.ts`) | Vitest shard wall on GitHub-hosted runners, 2026-12-02: 23.6 min average / 29.6 max over the day's other 56 shards → 15.9 / 18.1 on this branch (4 shards, two full runs), about a third; the summed jsdom `environment` phase fell from ~390–710 s to ~30–55 s per shard | only Node builtins and `.node` addons, `process` (so `process.env` writes outlive a file; `vitest.setup.ts` restores it after each file), the natively loaded jsdom module and Vitest's source-text cache are shared by the files of a worker, so a class from one of those can differ in an `instanceof` from a per-file fork (react, Testing Library and other packages are re-evaluated for every file); per-file DOM isolation holds only with 2+ workers (a single worker batches every file into one window: the config keeps `forks` for `EW_VITEST_WORKERS=1`, `--maxWorkers=1` and `--no-file-parallelism`, and `vitest.setup.ts` throws if a window is reused); files that replace `location` / `window` (`vi.stubGlobal` or `Object.defineProperty`) cannot run on a vm pool (the jsdom window's `location` is non-configurable), nor can files that server-render with `renderToReadableStream` (observed: the stream never settles, both such files timed out on `vmForks` and passed on `forks`); both live in a `dom-forks` project that keeps fork-per-file (`vitest.config.ts` finds them by scanning `*.test.tsx` for those patterns at config load, so a new one routes itself; one sync read of every test file per vitest start); `vmMemoryLimit: '1500MB'` recycles a bloated worker; peak RSS of the largest process rose from ~1.0–1.1 GB to ~1.8–1.9 GB per shard (`/usr/bin/time -v`, 2026-11-17), well inside the 7 GB runner with two workers |

The cheapest lever of all is on the author's side: **push less often**. Every
push to a non-draft PR is ~15 runner-minutes across the workflows; squash
locally, or keep the PR a draft until it is ready.

## Runners

Eight no-secret jobs can run on Ubicloud managed runners instead of GitHub-hosted
ones. Each reads a repository variable and falls back to its GitHub-hosted label
(`ubuntu-latest`; BROWSER `ubuntu-24.04`) when it is unset, so **an empty variable
always means GitHub-hosted**.

The four jobs that start a local Supabase stack (Replay from zero, Playwright suite, Embed probe, Tap-target smoke) all do it through `scripts/ci/supabase-start.sh`: it reserves the stack's host ports 55320-55329 from the kernel's ephemeral range and retries once when `supabase start` fails with "address already in use" (continues eaglewatch-ph/eaglewatch#3056).

| Group | Variable | Jobs |
|---|---|---|
| CHECKS | `CI_RUNNER_CHECKS` | Typecheck + Vitest (the three `unit` legs; the aggregator is hosted) and the two Vitest legs of `time-bomb.yml` |
| LIGHT | `CI_RUNNER_LIGHT` | Static guards |
| DB | `CI_RUNNER_DB` | Replay from zero, SQL arms, Embed probe |
| BROWSER | `CI_RUNNER_BROWSER` | Playwright suite, Tap-target smoke (hosted fallback **`ubuntu-24.04`**, see below) |

Everything else — Claude review jobs (OAuth token), definer drift (prod DB
secrets), WebKit date+time parity (macOS), pipeline-guards, the small `gh`-only
jobs, all of DRMed — stays GitHub-hosted. `npm run lint:runner-policy` (a Static
guards step) enforces this: routed jobs use the exact
`${{ vars.CI_RUNNER_<GROUP> || '<hosted label>' }}` form (`ubuntu-latest`; BROWSER `ubuntu-24.04`), hold no secrets,
declare permissions ⊆ `{ contents: read, issues: write, pull-requests: read }`
(`issues: write` only for the broken-main clear step, which lives in the hosted
`checks` aggregator since 2026-11-03; `pull-requests` is
**read** only, for Typecheck + Vitest's docs-only `decide` step), check out with
`persist-credentials: false` (every checkout step), and never run under
`pull_request_target`; secret-bearing jobs must stay on literal GitHub-hosted
labels. Group list: `scripts/lib/runner-groups.mjs`.

**Playwright needs a pinned Linux image (2026-11-09).** `ubuntu-latest` moved to
Ubuntu 26.04, where Playwright 1.59 cannot install its browsers ("does not support
chromium on ubuntu26.04-x64"), so every E2E run failed. The BROWSER group therefore
falls back to `ubuntu-24.04`, `claude.yml` (which installs chromium) is pinned to it,
and the runner-policy guard flags any job that installs Playwright browsers on
`ubuntu-latest`. The `claude` job runs `npx playwright install` without `npm ci`, so
its Playwright is unpinned (the latest from the registry): lift its pin once the latest
Playwright release supports 26.04. `e2e.yml` and `tap-target-measure.yml` use the
repo's Playwright and unpin when that is bumped.

**Switch:** `npm run ci:runner -- status` · `set <group|all> ubicloud-standard-<n>-ubuntu-2404`
· `hosted <group|all> [--requeue] [--dry-run]`.

**Which side to be on (2026-11-17, the reserve rule).** The four routed groups stay on Ubicloud ALL month, so the
$300/month Enterprise credit pays for the jobs that must stay on GitHub-hosted runners (about 1,100 minutes a day of
secret-bearing, review and macOS jobs). This reverses the 2026-11-11 "hosted first" rule. The Ubicloud
GitHub app must be installed on the `eaglewatch-ph` org, or every routed job sits "Queued" with no runner (see the outage
runbook, which is the same symptom). Background: "Keeping the bill down", fifth round.

**The watchdog.** `npm run ci:allowance` (dry run by default, `--apply` to act, `--json` for a machine-readable
result) no longer switches CI back and forth: the four routed groups stay on Ubicloud all month and the tool only
watches. Every run makes two independent decisions. The **runner decision**, in this order:
1. a group is on GitHub-hosted runners (unset, `hosted`, or a pin such as `ubuntu-24.04`) and an open issue carries
   `ci-allowance:hold`: nothing moves and a hold notice repeats every run (the exception: the Ubicloud app is missing
   and at least one group is still on a `ubicloud-*` label, a mixed state after e.g. `hosted db`: that is the
   "unreachable" case below, which moves nothing);
2. a group is on GitHub-hosted and the Ubicloud app is missing: `blocked-not-connected`, one `ci-allowance:warning`
   issue ("Can't move CI to Ubicloud") that is refreshed, never duplicated, and that lists the groups on both sides;
3. a group is on GitHub-hosted: it is set back to `ubicloud-standard-2-ubuntu-2404` (exactly the groups found hosted,
   the others keep their label) and an unheld warning issue is closed. No tracking issue is opened and nothing is
   recorded;
4. the app does not count as connected while every group is already on Ubicloud: `ubicloud-unreachable`, one
   `ci-allowance:warning` issue saying CI is on Ubicloud but the app is no longer connected and routed jobs may sit
   Queued, on any day of the month with no usage gate; the fix is the outage runbook below;
5. the app is connected again: an unheld warning issue is closed; otherwise nothing.
The app counts as connected only when an active Ubicloud installation on `eaglewatch-ph` covers
`eaglewatch-ph/eaglewatch` ("All repositories"; a "selected repositories" installation counts only if the tool can read
that eaglewatch is in it, which the owner's `gh` token usually cannot, so choose All repositories); the warning issues
list why it does not count. Every lookup failure changes nothing and exits 1.

The **credit decision** (independent of the runner decision and of a hold) watches the Enterprise's $300 Actions credit,
summed over every org, leaving out public repos (GitHub bills them nothing and they do not use the credit; a repo whose
visibility cannot be read counts as private, and is listed in `unknownRepos` in the `--json` result; the public ones skipped are
listed in `excludedRepos` with their gross in `excludedUsd`). Only a repo's visibility NOW is known: usage from before it went
public mid-month is left out too, so any billed cash above $0 counts as the credit being spent. It opens one `ci-allowance:credit` issue per month ("Actions credit running low", or "Actions
credit spent" once usage is at or above $300) when usage is at or above **$250**, or from **$100** up when the credit is
projected to run out before the 1st at the month's pace (the $100 floor keeps early-month noise quiet; a group left on
GitHub-hosted costs about $35 a day and trips it within days). The first notice says which of three things is true
(spent, projected date, or only past $250 and projected to last the month); the issue lists the groups on GitHub-hosted
runners now, the usage and what GitHub actually bills (`cashUsd` in the `--json` result, the sum of the month's Actions `netAmount`). Later runs refresh the
same issue silently. An issue you close by hand is read as "acknowledged" and is not re-created that month. An issue from an
earlier month is closed with "New month: the Actions credit has reset", unless it carries the hold label; two open issues
for the same month (Mac and backup overlapping) are reduced to the oldest, the other closed as a duplicate. It never moves
anything to GitHub-hosted to use up leftover credit.

**Retiring the old issues.** Before 2026-11-17 the tool opened a `ci-allowance:switched` issue when it moved CI to
Ubicloud and moved CI back at the start of the next month. Every run now looks at the open issues that still carry that label: one without the
hold label gets a comment explaining the new rule and is closed; one that carries the hold label gets the same comment, loses
only its `ci-allowance:switched` label and stays open as the hold. The label itself is no longer created and is left on
GitHub. The `--json` result lists them as `retired` and `unmarked`.

**Hold, resume and take over.** To stop the tool moving a group back to Ubicloud (an outage, a test on GitHub-hosted
runners), **add the label `ci-allowance:hold` to any open issue** in `eaglewatch-ph/eaglewatch`: a standalone one,
the warning issue, or any other. Do this BEFORE `ci:runner hosted …` (the command prints a reminder). Every `--apply` run
creates the label if it is missing; if that ever fails, create it once by hand: `gh label create ci-allowance:hold --repo
eaglewatch-ph/eaglewatch --description "ci:allowance will not move CI to Ubicloud while an open issue has this label"`. While
a hold is open and a group is on GitHub-hosted runners the tool moves nothing, never closes a held warning issue, and a notice
pops up on every 3-hourly run: `notify` reads "the automatic move back to Ubicloud is ON HOLD (label ci-allowance:hold on #N) —
remove the label to resume", plus a "STALE HOLD" line once the hold issue is over 24 h old. `held` is always reported in the `--json` result and the dry run's `hold:` line, so a forgotten
hold cannot be silent, and a held day's Actions use is still reported by the credit watch. To resume, **remove the label or
close the issue that carries it**: the next run moves the groups back. There is no record to protect and nothing to take
over: the tool keeps no state of its own, so a hand setting of a runner variable to a `ubicloud-*` label is simply left alone,
and one to GitHub-hosted is undone unless held. The tool has two runners,
each every 3 hours: the **main** one is a launchd job on the owner's Mac (LaunchAgent
`com.jamila.ci-allowance`, `--apply --json`), using main's reviewed copy of the script through `git archive`;
the **backup** is the scheduled workflow `ci-allowance.yml` on GitHub (next paragraph).

**GitHub-side backup.** The Mac check is the main one. After every successful `--apply` run it records a
time stamp in the repo variable `CI_ALLOWANCE_LAST_CHECK` (not after a dry run, a failed lookup or a
failed apply). The workflow `CI allowance check (backup)` runs every 3 hours on a GitHub-hosted runner, always
reads the figures (so a broken token shows as a red run long before it is needed), and only acts when the Mac's
last successful check is more than 200 minutes old (or was never recorded). So after the Mac goes to sleep the
first backup action comes between about 3 h 20 min and 6 h 20 min after the Mac's last check, then every 3 hours
while the Mac stays quiet. Both runners see the same variables and issues, so whichever runs
second sees the first one's work and does nothing. One limitation: a backup run that acts on a stale heartbeat
while the Mac is waking up can open a second `ci-allowance:credit` issue for the same month; the next run keeps the
oldest one, refreshes it and closes the other as "Duplicate of #N".
- **Notices.** The workflow cannot raise the Mac pop-up. Its notice is the GitHub issue (email or phone);
  hold and failure notices appear in the run's job summary, and a failed check is a red run that GitHub emails about.
  A failed **scheduled** run also files the tripwire issue (`broken-main:ci-allowance`, via `broken-main-issue.yml`,
  the `tripwire` job, like the other scheduled watchdogs in "After a red main — the tripwire jobs"), so a dead
  backup does not depend on a failure email reaching anyone; the next green scheduled run closes it (the `clear`
  job). Both jobs use the built-in token with their own `issues: write` and never see `CI_ALLOWANCE_TOKEN`. Every
  step has its own timeout and they add up to under the job's 25 (checkout 2, Node 3, environment check 3,
  allowance check 10, summary 2; a test asserts the sum): a hang is then a step failure, the run ends red and the
  tripwire fires (a job-level timeout ends as "cancelled", which the tripwire ignores). The environment check also
  limits each GitHub call to 30 seconds. When it fails, the log and the job summary name the cause: the token was
  refused (HTTP 401, expired or revoked: see "Rotation"), the token cannot see the repository or environment (403/404),
  GitHub did not answer, GitHub was busy or rate-limited (5xx, 429, or a 403 for an exhausted rate limit; the next run retries),
  or the environment / secret placement is wrong.
  A summary that says "Changes made: unknown, possibly part of them" (or "cannot prove that nothing was changed")
  means a run may have stopped part-way: look at the repository variables `CI_RUNNER_*` and the open
  `ci-allowance:warning` / `ci-allowance:credit` issues before anything else.
- **Credential.** A classic personal access token of the SAME account the Mac's `gh` uses (ianjamila; one
  account means one token budget and one set of scopes, and one author on the tool's issues) with
  the scopes `repo`, `read:org` and `manage_billing:enterprise`, stored as the secret `CI_ALLOWANCE_TOKEN` in
  the environment `ci-allowance`, whose deployment branches are limited to `main` (a workflow edited on a PR
  branch cannot read it). **That rule is the only thing keeping the token away from a workflow pushed on another
  branch, and GitHub does not create it with the secret, so set it up FIRST, in this order:**
  1. Create the environment with a custom deployment-branch policy, then allow only `main`:
     ```
     gh api -X PUT repos/eaglewatch-ph/eaglewatch/environments/ci-allowance --input - <<'JSON'
     {"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
     JSON
     gh api -X POST repos/eaglewatch-ph/eaglewatch/environments/ci-allowance/deployment-branch-policies -f name=main -f type=branch
     ```
  2. Verify it. `gh api repos/eaglewatch-ph/eaglewatch/environments/ci-allowance` must show
     `"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}`, and
     `gh api repos/eaglewatch-ph/eaglewatch/environments/ci-allowance/deployment-branch-policies` must list exactly one
     policy, `"name": "main"` with `"type": "branch"` (`total_count` 1).
  3. ONLY THEN set the secret, **always with `--env ci-allowance`**: `gh secret set CI_ALLOWANCE_TOKEN --env
     ci-allowance --repo eaglewatch-ph/eaglewatch`, pasting the token at the prompt, never on a command line. Without
     `--env` it becomes a REPOSITORY secret, which a workflow on any branch can read.
  4. Verify where the secret sits (names and status codes only, never a value): the environment secret must exist and
     there must be no repository or organisation secret of that name, because `secrets.CI_ALLOWANCE_TOKEN` falls back
     to those:
     ```
     gh api -i repos/eaglewatch-ph/eaglewatch/environments/ci-allowance/secrets/CI_ALLOWANCE_TOKEN   # must be HTTP 200
     gh api -i repos/eaglewatch-ph/eaglewatch/actions/secrets/CI_ALLOWANCE_TOKEN                      # must be HTTP 404
     gh api repos/eaglewatch-ph/eaglewatch/actions/organization-secrets --jq '.secrets[].name'        # must not list CI_ALLOWANCE_TOKEN
     ```
     If the second answers 200, delete it (`gh secret delete CI_ALLOWANCE_TOKEN --repo eaglewatch-ph/eaglewatch`); an
     organisation secret is removed or narrowed in the organisation's Actions secrets settings.

  The first step of every run (`scripts/ci-allowance-env-check.mjs`) reads the same answers (steps 2 and 4) with the
  token and fails the run red, with the problem named and no token in the output, unless the environment is exactly
  that, the secret is in it, and no repository or organisation secret has the same name; an answer it cannot read
  (a status other than the expected one) is a failure too. It is a second line of defence (a copy of the workflow
  without the step is stopped only by the rule itself), so re-run the verification of steps 2 and 4 after any change
  to the environment or the secrets. The built-in
  `GITHUB_TOKEN` cannot read Enterprise billing or the org's app installations, and cannot write Actions
  variables. **Rotation:** make a new token, run the `gh secret set ... --env ci-allowance` of step 3, repeat step 4,
  revoke the old one. An expired or missing token means red runs and nothing changed.
- **Manual run.** Actions, then CI allowance check (backup), then Run workflow. It is a dry run unless "apply" is
  ticked (`gh workflow run ci-allowance.yml -f apply=false`).
- **Turn it off.** `gh workflow disable ci-allowance.yml` (the Mac check is unaffected).
- **Cost.** 8 runs a day of about 1 billed minute each, about 240 minutes, about $1.44 a month of the
  allowance, plus about as much again for the `clear` job (a second runner boot per run, about $1.44). It is not registered in `expected-checks` (schedule-only, like `definer-drift.yml`).

**Outage runbook.** Symptom: checks sit "Queued" for more than ~5 min, or
`npm run merge` prints the ci:runner hint. Then:
1. FIRST **add the label `ci-allowance:hold` to an open issue** (open one if none is open, or put the label on the open
   `ci-allowance:warning` issue); without a hold the next 3-hourly run moves the groups straight back to Ubicloud. Then run
   `npm run ci:runner -- hosted all --requeue` — deletes the
   variables, cancels runs whose jobs are queued on `ubicloud-*`, re-runs them on each group's hosted
   label (`ubuntu-latest`; BROWSER `ubuntu-24.04`; an unset BROWSER falls back to `ubuntu-24.04` by itself, so there is no
   pin to restore). The scan also covers queue-gate runs:
   routed jobs called as reusable workflows report under the caller (`queue-gate.yml`,
   `queue-gate-acceptance.yml`), which each group lists in `scripts/lib/runner-groups.mjs`.
   A group only acts on its OWN queued jobs (`hosted db` leaves a queue run that waits solely on E2E alone;
   `hosted all` takes both). A **merge-queue** run (`merge_group`) is only **cancelled**, which frees the
   queue, and never re-run: the cancelled gate drops its PR from the queue, so **put each PR back in the
   merge queue** afterwards (`npm run merge`, or the owner's merge). The command lists them as `PR #<n> (run <id>)` (the run id alone when the queue branch name is not recognised). A queue run whose cancel
   `gh` refuses counts as a failure (exit 1), never as cancelled. This manual command cancels everything stuck, however briefly queued.
2. Confirm: the re-run jobs show a GitHub runner name.
3. Check https://status.ubicloud.com (or the console). Once Ubicloud is healthy, **remove the hold** (remove the
   label, or close the issue that carries it): the next run moves the groups back to Ubicloud by itself (do not
   `set` by hand). Keep GitHub's spending budget able to absorb a fallback day (~$20); a held day also uses the
   Actions credit, which the credit watch reports (a `ci-allowance:credit` issue when it is projected to run out).

**Rollback order.** To undo this feature, FIRST add the `ci-allowance:hold` label to an open issue (without a hold the
watchdog moves a group you put back on GitHub-hosted back to Ubicloud within 3 hours), THEN delete the variables
(`npm run ci:runner -- hosted all --requeue`), THEN revert the PR. Deleting the variables is what actually moves queued
jobs back to GitHub-hosted; reverting first leaves nothing reading the variables, which is harmless but does not move
a job that is already queued on `ubicloud-*`. Before reverting the PR that introduced the watchdog, check that NO open
issue carries `ci-allowance:switched` (`gh issue list --label ci-allowance:switched --state open`) and remove the label
from any that does: the older tool would otherwise move CI back to GitHub-hosted on the 1st.

**Measured** (probe on PR #1372, run 37749761086, 2026-10-08, same commit; image
`ubuntu24 20260901.1.0`; queue p90 22 s; the DB jobs landed on distinct VMs 4/4).
Minutes per job on GitHub-hosted / `ubicloud-standard-2` / `ubicloud-standard-4`:

| Job | Hosted | std-2 | std-4 |
|---|---|---|---|
| Typecheck + Vitest (one job, before the 2026-11-03 sharding) | 18.9 | 10.3 | 9.4 |
| Playwright e2e | 13.2 | 9.9 | 12.5 |
| SQL arms | 7.5 | 8.7 | 9.8 |
| Tap-target smoke | 7.0 | 5.7 | 5.4 |
| Replay from zero | 2.8 | 2.7 | 2.6 |

Cost per job in USD, hosted / std-2: checks 0.114 / 0.0138 · e2e 0.084 / 0.0125 ·
sqlarms 0.048 / 0.0112 · tapsmoke 0.048 / 0.0075 · replay 0.018 / 0.0037.
Size rule: take 4 vCPU only when its duration is ≤ 0.6× the 2 vCPU duration. No
job came close, so **all four groups use `ubicloud-standard-2-ubuntu-2404`**.

**Measured again, 2026-10-14 → 10-19** (all four groups on Ubicloud standard-2
with the account's premium toggle on, which put 110 of 110 sampled jobs on
"VM Family: premium"). Over 58 Typecheck + Vitest jobs, `Run unit tests` took
a median 15.1 min (p90 18.7) for ~29k tests. That is 0.52 min per 1k tests,
the same as the 0.517 measured on standard before. SQL arms shards had a median
of 9.6 min (n=16). There were 2 re-runs in 5.8 days, both E2E, against 33 a
week before; checks.yml had 0 failures and 0 re-runs in 107 runs. The 2-worker
Vitest setting (`--maxWorkers=100%`, #1327) therefore stays, because nothing
points at it.

Premium and standard on the same commit (82e9dbb18, `workflow_dispatch`
2026-10-19, one run each; VM family confirmed from the job logs):

| Step | premium | standard |
|---|---|---|
| Run unit tests | 12.5 | 13.5 |
| Typecheck + Vitest (job) | 14.7 | 16.0 |
| SQL arms, slowest shard | 9.1 | 10.4 |
| Replay from zero (step) | 2.3 | 2.4 |

Premium is ~8–12% faster for ~60% more per minute ($0.002 vs $0.00125 at
2 vCPU), so a job costs ~45% more. That is ≈ +$20/month for about a minute
less per PR. **The premium toggle is OFF** (owner, 2026-10-19). One pair is
inside the ±10% run-to-run noise, so re-measure before turning it back on.

The E2E failures that used to make most PRs red (18 of 22 jobs in that week)
were not runner faults. One was head-sa.spec.ts:182, fixed by #1483. The rest
were strict locators hitting React's hidden streaming copy under `next start`;
`settleStream` in `e2e/fixtures/nav.ts` now waits that copy out.

---

## Repository variables: `OPS_HOST` and `APP_REPO`

Two repository variables (Settings, Secrets and variables, Actions, **Variables**) let one codebase live in the private repo and in
a public copy without the public copy running the owner's operations. Both are read with `vars.`, never secrets.

- **`OPS_HOST`** — set to `true` ONLY on the repository that is the ops host (the private `eaglewatch-ph/eaglewatch`).
  Every job in `definer-drift.yml` and `ci-allowance.yml` starts with `if: vars.OPS_HOST == 'true'` (AND-ed in front of the job's own
  condition, in parentheses), so on a repository without the variable they never queue a runner: no production credentials are
  read, no issue is opened, no billing is touched. **Set it on the private repo BEFORE this change merges**
  (`gh variable set OPS_HOST --body true --repo eaglewatch-ph/eaglewatch`), or the weekly drift audit and the 3-hourly allowance
  backup silently stop (every job skipped is green and files nothing). Never set it on a public copy. Check:
  `gh api repos/<owner>/<repo>/actions/variables --jq '.variables[].name'`.
- **Lead recipients (Vercel env, not a repository variable)** — `lib/website-leads/recipients.ts` has no built-in addresses any more.
  Set `LEADS_INQUIRY_RECIPIENTS` and `LEADS_APPLICATION_RECIPIENTS` (comma-separated) in Vercel Production AND Preview **BEFORE
  this change merges**, or instant lead e-mails stop, digests hold and survey reminders send nothing (the leads themselves are
  still saved; the cron runs show as degraded on Cron Health). Check: `vercel env ls` (names only).
- **Proposal contact and Guard Guide directory (Vercel env, not repository variables)** — the proposal reply-to inbox, the business
  mobile and the Guard Guide people's names and phones are no longer in the code. Set all four in Vercel Production AND Preview
  **BEFORE this change merges**: `PROPOSAL_REPLY_TO` (comma-separated, first is primary) and `PROPOSAL_CONTACT_MOBILE` (a missing one
  fails the production build and makes the proposal e-mail / PDF report an error); `NEXT_PUBLIC_GUARD_GUIDE_NAMES` and
  `NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES` (JSON maps keyed by contact id: the NAMES map has exactly the seven person ids
  `head-1`..`head-5` and `senior-1`..`senior-2`; the CONTACT_PHONES map keeps every directory contact id, the 14 department ids plus
  those same seven person ids, and only the person keys changed; the old per-person ids no longer match, and a production build
  fails on a missing or old-keyed map). Check: `vercel env ls` (names only).
- **`APP_REPO`** (optional, `owner/name`) — which repository's CODE `definer-drift.yml` audits. Unset (today): the job checks out
  its own repository exactly as before. Set (e.g. `eaglewatch-ph/eaglewatch-app`, once that repository is public): each job runs
  `git clone --depth 1 https://github.com/<APP_REPO>.git` instead of `actions/checkout`: anonymous, no token, no PAT, no secret
  (`actions/checkout` cannot fetch without a token), and only a strict `owner/name` is accepted. It must be a PUBLIC repository.
  The issues and drift reports the job opens stay in the repository the workflow runs in (the private one). The audit still reads
  PRODUCTION with this repository's secrets, so `APP_REPO` must name a repository the owner controls.
- Tests: `scripts/__tests__/ops-workflows.test.ts`.

## Adding a new gate

1. Write the workflow. Give the job an explicit `name:` — that string is the
   GitHub check name and what `gh pr checks --json name` returns.
2. Register it in `scripts/lib/expected-checks.mjs`: `name` = the job's `name:`,
   `paths` = a copy of the workflow's `on.pull_request.paths`. A check that
   branch protection REQUIRES cannot be path-filtered: give the workflow no
   `pull_request.paths` and register it `when: 'always'` (add
   `skipsDocsOnly: true` if its steps skip on a docs-only PR via
   `scripts/ci-docs-only.mjs` — copy `checks.yml`, and keep the job reporting
   success; do NOT skip the whole job). A check published through the
   commit-status API instead of a job adds `reportedBy: 'status'`.
3. Do the same for EVERY OTHER JOB in that workflow, or excuse it in
   `NON_GATING_JOBS` (same file) with a reason. A `tripwire` belongs in the
   exemption list, not the registry — but every job has to be in one of them.
4. Add a row to the table above.
5. Run `npm run lint:checks`.

The path lists are **duplicated by hand** in `expected-checks.mjs` rather than
parsed out of the YAML. That is deliberate: no YAML parser is a dependency of
this repo, and a wrong parse would fail *open* — the exact failure mode the
registry exists to prevent. Keep them in sync manually.

`npm run lint:checks` (`scripts/check-expected-checks.mjs`, a step in
`static-guards.yml`) catches the drift modes that a human will not:

- a `pull_request`-triggered workflow that is in neither `EXPECTED_CHECKS` nor
  `KNOWN_NON_GATES` — i.e. a new guard that is silently advisory. "PR-triggered"
  means `pull_request:` **or** `pull_request_target:`, written as a block key at
  any indent and bare or quoted, as a block sequence (`on:` then `- pull_request`),
  in flow form (`on: [pull_request]`), or as a plain scalar (`on: pull_request`).
  Every spelling it could not see meant a workflow written that way was never
  asked to register and could go red without blocking a merge — the flow forms
  and `pull_request_target` closed 2026-08-26; the quoted key, the non-2-space
  indent, the block sequence and the plain scalar closed 2026-09-07. This
  predicate reads RAW text and deliberately OVER-flags: a `pull_request:` inside
  a comment or a `run: |` block is a KNOWN false positive, kept because it fails
  loud where a missed trigger fails silent. It still ignores
  `pull_request_review*`, which are not PR-check triggers;
- a registration whose workflow is gone, or whose job was **renamed** — which
  makes the registration permanently unsatisfiable, so every PR touching its
  paths would be blocked as "never reported". Job names are resolved by WALKING
  the `jobs:` block, not by grepping for a `name:` line: a job's name must be
  its own direct child, so a step's `name:`, an artifact's `with: name:`, a
  job-level `env: name:`, a commented-out job, and a `run: |` heredoc printing
  the old name no longer resolve a registration. Nine such decoys were measured
  against the old grep before this changed. A job with no `name:` is resolved by
  its `jobs:` key, which is what `gh pr checks` reports for it;
- an `ADVISORY_CHECKS` entry with no reason, one that is also a registered gate
  (which would silence that gate), one naming a job no workflow defines, or one
  whose workflow is not itself a `KNOWN_NON_GATE`. This is the entry that buys
  silence, so it gets the strictest checking.

- a JOB inside a registered workflow that is itself unregistered, not advisory
  and not in `NON_GATING_JOBS`. The check above keys on the WORKFLOW, so a file
  counts as covered the moment ANY one of its jobs is registered — which meant
  deleting a second job's registration left the file still registered and that
  job quietly un-obliged, with nothing anywhere saying so. Measured on
  `migration-replay.yml`: removing the six-line `SQL arms` entry left every
  guard green, `lint:checks` included. The registration-DELETION case is the
  one nothing else covered — a RENAME is caught by the orphan check above,
  because a renamed registration still exists to be walked, and a deleted one
  does not;
- a `NON_GATING_JOBS` entry that suppresses nothing: no reason, a malformed key,
  a missing workflow, a job that workflow does not define (the rename case —
  the old key then excuses nothing AND the new name is unexcused, so the
  per-job check is about to demand it), a contradiction with a registration, or
  a file `KNOWN_NON_GATES` already excuses whole. Same reasoning as the
  `ADVISORY_CHECKS` rules above: an exemption that looks like it covers
  something and does not is exactly the hole the per-job check exists to close;

- a workflow whose `jobs:` block the walker could not read — a flow-style job
  map, a block-scalar job name, a duplicate top-level `jobs:` key, or no `jobs:`
  at all. Reported rather than skipped: an unparsed workflow resolves no job
  names, so it would otherwise look exactly like a clean one.

- **Direction 7 (paths drift)** — a registered `paths` list that no longer equals
  its workflow's `on.pull_request.paths`, and the inverse for the always kinds: a
  `pull_request.paths` filter on a workflow registered `always`
  (the forever-blocked-PR shape), or a registration that obliges nothing, or both a
  `when` and `paths`;
- **Direction 8 (docs-only routing)** — a `skipsDocsOnly` workflow that no longer
  runs `scripts/ci-docs-only.mjs` (a copy of the rule in shell drifts), gates on
  `== 'true'` (an unwritten output would skip the suite into a green job), gates
  on a step id nothing defines, or has a step after the decide step that is not
  gated on `steps.<id>.outputs.run != 'false'`.

It cannot verify that a workflow's *non-required* triggers (a nightly's schedule, a
`workflow_dispatch`) fire when they should. That stays on you.

---

## Node version

Every job here uses `actions/setup-node@v4` with `node-version: '24'`, the
same major production runs on (the Vercel project's "Node.js Version" setting
is **24.x**) and local dev uses. Keep the three on one major: when they split,
CI tests a runtime nothing ships on. Until 2026-10-06 CI was on 20 while prod
and dev were on 24, and the gap was real — Node 22+ defines a global
`navigator` that 20 does not, so a test that passed locally failed on CI with
`navigator is not defined` (see the comment in `vitest.config.ts`). Bump the
Vercel setting, this list and `@types/node` together.

`node-version: '24'` alone takes the runner image's cached 24.x, and that differs between GitHub-hosted and Ubicloud images. The two
`migration-replay.yml` jobs whose digests must agree (`sql-arms-pass`, `sql-arms-shard`; the digest includes the Node version) add
`check-latest: true`. Other jobs do not need it.

The version floats to the **latest** 24.x on purpose: do not pin a specific
older patch. The float has been load-bearing before — Vitest 4 + Vite reach
`require()` on an ESM `std-env`, which needs unflagged `require(esm)` (Node
20.19.0+; every 22.12+/24.x has it). On a too-old Node the suite does not fail
a test, it fails to start:

```
Error [ERR_REQUIRE_ESM]: require() of ES Module .../std-env/dist/index.mjs not supported
  failed to load config from vitest.config.ts
```

For a while (#1299) `@googleapis/sheets` v17+ also required Node ≥22; that
dependency went with the unused Sheets export on 2026-10-06, so no package
pins the floor today. Stay on 24 anyway, to match production.

**Heap.** The `tsc --noEmit` step in `checks.yml` sets
`NODE_OPTIONS=--max-old-space-size=6144`. Node sizes
its default heap from host memory, so `tsc` passes on a dev Mac and dies on the
runner at the heap limit with `FATAL ERROR: Ineffective mark-compacts near heap
limit` (exit 134) — which reads like a crash, not a type error. The program
grows with the repo: ~2.7GB when the limit was first set to 4096, ~4.5GB by
2026-10-06 (when 4096 began OOMing intermittently and was raised to 6144), then
~3.0GB once `lib/sheets.ts` swapped the umbrella `googleapis` package (type
declarations for every Google API — two thirds of what tsc parsed) for the
Sheets-only `@googleapis/sheets` (itself removed on 2026-10-06 with the
unused Sheets export). Prefer per-API packages to umbrella SDKs.

**TypeScript 7 (2026-12, #2992).** The type-check now runs on the native TS 7
compiler (devDependency alias `typescript7`; the root `typescript` stays 5.9
because ~32 repo guards use its compiler API, which TS 7 does not export).
`npm run typecheck` (CI's `tsc --noEmit` step, `verify` full and quick, local)
asks `scripts/lib/typecheck-compiler.mjs`: `--noEmit --incremental false
--checkers 1`, queue kind `tsc7` (6000 MB / 2 cores, `GOMAXPROCS` pinned to the
reserved cores). Cold on a Mac that is ~25 s at 5.2 GB RSS; TS 5.9 was ~65 s at
6.4 GB. Checkers 1 was chosen by a runner trial (2026-12-11): 2 checkers missed the
1,500 MB headroom bar 3 of 3 times on the runner; 1 checker peaked at 5,301 MB RSS
with about 1.9 GB headroom. Known differences, accepted by the owner: (1) **`dom` lib**: TS 7's has
~186 globals TS 5.9's lacks, so TS 7 can accept a browser API the editor (5.9)
flags; the ES side is aligned (`tsconfig.json` `lib` lists the ES libs both
compilers ship, so Temporal, `Set` methods and `Map.getOrInsert` error on both);
(2) TS 5.9 auto-includes every installed `@types/*` package, TS 7 only those
imported (the two file lists are identical outside `node_modules`, and with
`--types <the imported 17>` identical everywhere); (3) type errors exit 1 on TS 7
and 2 on TS 5.9 (the report treats both as type errors when `error TS` lines
exist). **Rollback** (short-lived: TS 5.9 already ran at 96% of its heap): set
`TYPECHECK_COMPILER=ts5` on the step, or `npm run typecheck:ts5` locally; if the
rollback itself no longer fits its heap, the lever is splitting the program (3
ways), not a bigger heap. The report line is now `tsc (TS 7): peak RSS N MB,
MemAvailable at start N MB, estimated headroom N MB` (a warning below 1,500 MB;
an estimate, not a pass verdict). A temporary nightly parity sample ran TS 5.9
on the same commit after a green TS 7 run; two samples completed clean (2026-12-12,
and 2026-12-13 in run 49079416117), so it was removed in #117 (issue #116).

The step runs `tsc --diagnostics` and hands the output to
`scripts/tsc-memory-report.mjs`, so **every run's job summary shows
`tsc heap: N MB of 6144 MB (P%)`**; past 80% it raises a `::warning::`, and on
an OOM an `::error::` that says it is not a type error. The report never changes
the step's verdict. Re-measure with `npx tsc --noEmit --extendedDiagnostics`
("Memory used", delete `tsconfig.tsbuildinfo` first or the incremental cache
hides the check phase) before raising the limit. Reproduce any "passes locally,
OOMs in CI" job with:

```sh
NODE_OPTIONS=--max-old-space-size=2048 npm run typecheck
```

## What is NOT covered by any gate

Worth knowing before trusting a green PR:

- **RSC serialization.** Passing a function across a Server→Client boundary
  passes `tsc` and `vitest` and crashes at SSR render. Only `npm run build` or a
  real page load catches it. See CLAUDE.md → "RSC serialization boundary check".
- **Next's generated route types.** `tsconfig.json` includes
  `.next/types/**/*.ts`, which only exists after a build. CI never builds, so
  route-shape regressions are not typechecked.
- **Runtime behaviour on real data.** `Replay from zero` proves migrations
  *apply*; it does not prove they are *correct* against production rows.
- **Lint beyond React hooks.** ESLint runs ONLY `react-hooks/rules-of-hooks` +
  `exhaustive-deps` (`npm run lint:hooks`, a step in `checks.yml`, since
  2026-10-02). No other ESLint rule is gated, and `next lint` runs nowhere.
- **`'use server'` modules with unconventional names — for RATE LIMITING only.**
  The rate-limit ratchet (`__tests__/rate-limit-enforcement.test.ts`) globs
  `actions.ts` / `*-actions.ts` / `*-action.ts` only, so e.g.
  `lib/deployment-soundoff/record.ts` is a server action it cannot see. The
  **authorization** guard does not share this blind spot: it selects modules by
  the `'use server'` directive itself, not by filename, which is how it reaches
  **271** action modules where the ratchet's glob sees 205.

- **Whether an authorization check is the RIGHT one.** `check-action-authz.mjs`
  proves an action *reaches* a gate; it cannot prove the gate is the correct
  section key, or that a self-scoped action re-verifies a client-supplied id
  against the caller. It also stops at the file boundary — an action whose gate
  lives in an *imported* helper reads as ungated and needs an `authz-ok:` marker
  naming that helper. Deliberate: dataflow analysis fails open, which is the one
  thing a security guard must never do.

- ~~**Classification-only gating**~~ — **now enforced**, no longer a gap.
  `requireSectionEdit(key)` is the one gate that does not prove a *role*: it
  applies the admin-classification axis, and `lib/admin-rbac/require.ts:33` is
  literally `if (!access.isAdmin) return { ok: true, access }`. Every
  supervisor, SA and plain guard passes through by design, because the action's
  own role check is meant to authorize them. Where that role check is missing,
  the action *looks* gated and is open to any signed-in account. The rule
  shipped in #842 behind `--strict` because it matched **87** exports on
  arrival, and gating a merge on a backlog that size teaches people to ignore
  the guard. #884 cleared the `clients` slice by hand; the PR that rewrote this
  bullet cleared the remaining 87 and **deleted the flag** rather than leaving
  it switched off — a two-tier guard whose default tier is the lenient one
  stops catching the thing it was written for. There was deliberately never an
  allowlist: a rule that got turned on is honest, an 87-entry exemption list is
  what #835 had to spend a PR cleaning up.

  What it now blocks: an action whose only gate is `requireSectionEdit`. The
  fix depends on who legitimately calls it — `requireAdminSectionEdit(key,
  label)` for an admin-only surface, or `requireSectionEdit` **plus** the role
  gate that authorizes non-admins (`requireSupervisorOrAdmin` /
  `requireSaOrAdmin` / `requireSAScope`) where supervisors and SAs really do
  use it.

- **Role-gated but classification-blind — reported, NOT blocked (tier 2).** The
  mirror image of the bullet above, and the subtler half. `requireAdmin()`
  proves admin-*tier*; it never says *which* admin. An admin carrying a `write`
  restriction on a section is still `isAdmin`, so a role gate alone lets them
  make a write the classification matrix denies — and tier 1 reports the action
  clean, because it does reach a real gate. Four HR employee writes shipped in
  exactly that state (`createEmployee` / `updateEmployee` / `deleteEmployee` /
  `upsertSupervisorProfile`), every one of them "0 unreviewed".

  Tier 2 flags an export that reaches a role gate but no classification gate,
  when its file path resolves to a real `section_key` via the live
  `ADMIN_SECTIONS` registry (parsed out of `lib/admin-rbac/sections.ts` at run
  time, so the two cannot drift). The fix is to PAIR, not replace: keep the role
  gate, add `requireSectionEdit('<key>')`. The key is the section the **calling
  page** lives under, not the table written — #890 recorded that actions
  carrying different keys in different files were correct for this reason.

  It is **advisory**: it prints a per-section count and never changes the exit
  code, and `--advisory` prints the list. That is the `--strict` lesson applied
  a second time — the rule matched 171 exports on arrival, and a guard switched
  on over a backlog that size teaches people to route around it. The same
  `// authz-ok: <why>` marker silences both tiers. Promote it to failing once
  the count reaches zero, deleting the advisory tier rather than leaving it
  switched off.

  Two things it deliberately says nothing about: actions in `lib/` and
  `components/`, which are shared across pages and have no single calling
  section to infer; and the four standalone admin NavItems (Manage Users, App
  Settings, Audit Log, Cron Health), which carry no section key by design.
