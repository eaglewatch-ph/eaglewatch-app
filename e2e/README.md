# E2E test suite

Playwright tests for the critical Guard Requests flows, run against an
**ephemeral local Supabase stack** (Docker) — never a hosted/prod project. Six
guard-request specs plus `auth` + `rate-limit`:

1. `supervisor-files-vl.spec.ts` — supervisor files a VL request from the roster → shows in admin queue
2. `admin-approves.spec.ts` — admin approves a pending request (+ notification fan-out)
3. `admin-flags-supervisor-revises.spec.ts` — admin flags → supervisor revises from the roster → back to pending
4. `admin-cancels.spec.ts` — cancelling an approved request rolls back employee status
5. `bulk-approve.spec.ts` — bulk-approve 3 pending requests
6. `consec-do-eligibility.spec.ts` — NCR vs province detachment Consec-DO gating

## How it works

Everything runs locally against a throwaway Supabase stack — **$0, isolated,
can never touch prod**. `e2e/fixtures/test-env.sh` holds the well-known **public
local demo keys**; CI swaps them for the running stack's new Supabase key format
with `e2e/fixtures/local-api-keys.sh`. The seed/test helpers refuse
any non-local URL (`localhost` / `127.0.0.1` / `*-preview.supabase.co`).

```
supabase start   → local Postgres + Auth + Storage + REST containers
supabase db reset → replay ALL migrations from zero onto a clean DB
seed-db.mjs       → fixed-UUID admin + supervisor + 2 guards + 2 detachments
playwright test   → boots `npm run dev` (:4000) + runs the suite
```

The local stack lives entirely in `supabase/config.toml` (ports shifted to
**55xxx** so it can coexist with other local stacks — API on `55321`).

## Running locally

Prereqs: Docker running + the `supabase` CLI on PATH.

```bash
# 1. Bring up the stack + replay migrations
npm run db:start             # = supabase start minus studio/imgproxy/edge-runtime/logflare/vector,
                             #   the same exclusions CI uses (~1 GB lighter); plain `supabase start` also works
supabase db reset            # replays every migration from zero (idempotent)

# 2. Load the (committed, public) env + seed fixtures
set -a; . e2e/fixtures/test-env.sh; set +a
node e2e/fixtures/seed-db.mjs

# 3. Run the suite (auto-boots `npm run dev` on :4000)
npx playwright install                     # once, to get the browsers
npx playwright test --project=chromium     # what e2e.yml runs

# Useful variants
npx playwright test e2e/guard-requests/                 # just guard-requests
npx playwright test --debug e2e/guard-requests/bulk-approve.spec.ts
npx playwright test --project=webkit-phone              # the tap-target smoke
npx playwright show-report
```

> **Two projects, two workflows — name the one you want.** `chromium` is the
> suite; `webkit-phone` is `e2e/tap-targets/**` only, and it needs WebKit
> installed. A bare `npx playwright test` runs both, which is fine locally after
> `npx playwright install` but is why CI names its project: `e2e.yml` installs
> chromium only, and a bare run there failed all 10 tap-target specs with
> `browserType.launch: Executable doesn't exist at …/webkit-2272/pw_run.sh` on
> every push to main. WebKit is installed and run by
> `.github/workflows/tap-target-smoke.yml` instead.

> **Write specs against `e2e/fixtures/test.ts`, not `@playwright/test`.** Its `test` / `expect` are the
> same, plus an automatic dup-window probe on every browser context of the test (including ones you create with
> `browser.newContext()`): it records when a streamed Suspense segment still parked in `<div hidden id="S:N">`
> holds an id that also exists outside it — the "element resolved to 2 elements" flake. A dup window **fails the attempt** by
> default (`dupProbeFail: true`; it was report-only until #1452 was fixed: the shell providers now publish stable
> stores, see `lib/ui/value-store.ts`). A spec that must keep it off writes `test.use({ dupProbeFail: false })` with
> a reason. Stuck segments and hydration errors stay report-only: they are attached as `dup-probe` and counted in the job
> summary. `npm run lint:e2e-fixture` blocks a direct import, and the reporter still fails the run for a test that
> ran without the fixture.

> **Local gotcha:** after every `supabase db reset` you must **re-seed** (reset
> wipes the fixtures) and **restart `npm run dev`** — a long-lived dev server
> rejects session tokens minted against the post-reset DB and redirects valid
> cookies to `/login`. (Non-issue in CI: every run gets a fresh server.)
>
> Kill it by port, never a broad `pkill`: `lsof -ti tcp:4000 | xargs -r kill`.
> `playwright.config.ts` sets `reuseExistingServer: !process.env.CI`, so a stale
> server left over from an earlier run is silently adopted by the next one.

> **Local gotcha 2 — prefer `supabase stop --no-backup && supabase start` over a
> bare `db reset`.** `db reset` does not reliably restart *every* container: the
> DB, auth and realtime come back while `rest` (PostgREST) and `kong` can keep
> running with a schema cache from before the reset. PostgREST then fails the
> `profiles` lookups the session check depends on, so **every** page redirects to
> `/login` and the whole suite fails with "element(s) not found" — which looks
> like mass spec breakage rather than an environment problem. `docker ps` gives
> it away: mismatched container uptimes. A stop/start replays migrations from
> zero and brings the whole stack up consistently, which is also exactly what CI
> does.

> **Match CI when validating: `npx playwright test --workers=1`.** CI runs
> `workers: 1` (+ `retries: 2`) while local defaults to parallel workers. Several
> specs share fixture rows and DB state, so running them in parallel produces
> failures that do not reproduce in CI — and, worse, hides ordering bugs that do.
> A local run that disagrees with CI is usually this.

## Environment

All env is in **`e2e/fixtures/test-env.sh`** — committed, because the keys are
the public local demo keys and the IDs describe synthetic rows in a throwaway
DB. There is nothing secret to configure. Source it (`set -a; . …; set +a`)
before the seed and before Playwright.

CI sources `e2e/fixtures/local-api-keys.sh` right after it, which replaces the
two API keys with the running stack's new Supabase key format (it needs `jq`,
and stops if no such stack answers):

```bash
set -a; . e2e/fixtures/test-env.sh; . e2e/fixtures/local-api-keys.sh; set +a
```

`test-env.sh` keeps the old demo keys on purpose: `npm run env:local`, the guide
scripts and the two tap-target workflows read it, and they work on any local
stack.

Key vars (see the file for the full list + values):

| Var | Meaning |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | `http://127.0.0.1:55321` (local API) |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` | public local demo keys; in CI, the running stack's new-format keys (`local-api-keys.sh`) |
| `E2E_TEST_ADMIN_EMAIL` / `E2E_TEST_SUPERVISOR_EMAIL` / `E2E_TEST_PASSWORD` | seeded login users |
| `E2E_TEST_ADMIN_USER_ID` | admin `auth.users.id` |
| `E2E_TEST_SUPERVISOR_ID` | supervisor **auth** id (FK target of `filing_supervisor_id`) |
| `E2E_TEST_SA_EMAIL` / `E2E_TEST_SA_ID` | optional Security Assistant login + auth id (employee_type `sa`, roles guard/supervisor/sa); `store-groups.spec.ts` skips its SA arm when unset |
| `E2E_TEST_PALETTE_SA_EMAIL` / `E2E_TEST_PALETTE_SA_ID` | SECOND Security Assistant (same roles) that owns three `E2E Palette …` detachments, for `sa-palette.spec.ts` (Cmd-K scopes to the caller's own detachments). Always set by `test-env.sh` and seeded by `seed-db.mjs` section 10; if the session is missing the spec FAILS (it does not skip) with a "re-run seed-db.mjs" message |
| `E2E_TEST_GUARD_ID` / `E2E_TEST_NCR_GUARD_ID` | guard `employees.id`s |
| `E2E_TEST_INVITE_EMAIL` | contact address on the NCR guard's `employees` row (not a login) — the only *sendable* bulk-invite candidate; every other fixture employee has a NULL email, so this is what keeps the drive's send path reachable |
| `E2E_TEST_DETACHMENT_ID` | province detachment (allows Consec-DO) |
| `E2E_TEST_NCR_DETACHMENT_ID` | NCR detachment (blocks Consec-DO) |

Safety: `seed.ts` / `seed-db.mjs` hard-reject any non-local URL (override only
with `E2E_ALLOW_PROD=1`, which you must never do).

## Auth model

`e2e/fixtures/global-setup.ts` signs in **with password** (the local stack's
PKCE `/auth/callback` can't consume an admin-minted magic link), captures the
`sb-…-auth-token` cookies via a capturing server-client adapter, and writes two
storage states:

- `e2e/.auth/admin.json` — the default session (`use.storageState` in the config)
- `e2e/.auth/supervisor.json` — used by specs that act as the supervisor

A spec opts into the supervisor session either at file scope
(`test.use({ storageState: 'e2e/.auth/supervisor.json' })`) or per-context
(`browser.newContext({ storageState: 'e2e/.auth/supervisor.json' })` — the
two-session specs file as supervisor and verify as admin).

> The seeded supervisor needs a fresh `profiles.last_accessibility_at` (set by
> `seed-db.mjs`), otherwise middleware redirects every `/dashboard` hit to the
> `/accessibility/new` compliance gate. Admins are exempt.

> **The same applies to any non-admin fixture on PROD**, where nothing seeds it.
> `guard-fixture@example.com` sat 71 days stale, which is why the
> guard-role shell had never been rendered for a measurement — every
> `/dashboard` URL bounced. `scripts/perf/ttfb-ab.mjs --unblock-accessibility`
> stamps it fresh for the length of a run and restores the exact prior value in
> a `finally` block; do the same in any new prod smoke rather than leaving the
> stamp bumped, since it hides that account from the admin Accessibility queue.

> **A prod fixture must own its own `employees` row.** Until 2026-09-02 this
> guard fixture was linked to a *real* on-duty guard's record, so that guard
> carried the fixture's compliance date in the admin Accessibility queue and
> could never link his own account. It now has a dedicated
> `employee_type='office'` + `status='office_staff'` record — the one pair
> `lib/employee-statuses.ts` excludes from every operational status set, so a
> fixture cannot leak into a roster, headcount or AWOL sweep. Never point a new
> prod fixture at a real employee; create one of these instead.

## Fixtures + cleanup

`seed-db.mjs` is idempotent (re-run any time). Each spec creates its own rows
via `seedGuardRequest()` / form submission and tears them down in `afterEach`
via `cleanup()`. To clean up after a hung run:

```sql
DELETE FROM guard_request_audit WHERE reason ILIKE 'E2E%';
DELETE FROM guard_requests WHERE reason ILIKE 'E2E%';
UPDATE employees SET status = 'on_duty' WHERE id LIKE 'e2e0e3b0-%';
```

(Or just `supabase db reset && node e2e/fixtures/seed-db.mjs` for a clean slate.)

## Running in CI

`.github/workflows/e2e.yml` builds the same local stack inside the GitHub
runner — `supabase/setup-cli` → `supabase start` → `supabase db reset` →
`seed-db.mjs` → `playwright test`. It runs on PRs touching `app/`,
`components/`, `lib/`, `e2e/`, `supabase/`, `middleware.ts`, or the workflow,
plus manual `workflow_dispatch`.

**No GitHub secrets or variables are required** — the env is the committed
`test-env.sh`, and the stack is local-only so there is nothing prod to protect.

## Notes / gotchas

- Selectors lean on `getByRole` + name regexes; renaming a button label can
  break a test. The roster "file a movement" trigger is the clickable **status
  pill** (`<button>` whose name is the status, e.g. "On Duty"), not a button
  named "movement".
- The guard-request queue's bulk mode is entered via the **"Select"** toggle in
  the header; row checkboxes (`aria-label="Select row <id>"`) only render in
  bulk mode. Bulk "Approve" applies immediately (ids-mode, no confirm dialog).
- `FieldRow` form labels are **not** programmatically associated with their
  inputs, so the form specs target inputs by `div:has(> label:has-text(…))`
  rather than `getByLabel`.
- When a spec acts in a second browser context, **wait for the action to
  finish** (success toast, or the modal to close) before `context.close()` —
  closing mid-flight aborts the in-flight server action. Anchor the
  "modal closed" wait on stable text (a title), not the submit button (its
  label flips to "Submitting…").
- Keep the suite additive — one spec per critical path, not one mega-spec.
```

## Streaming reveal guard (#1452)

`e2e/streaming-reveal.spec.ts` defers React's streaming reveal (`window.$RV`) by 3 s on seven pages and fails on any
duplicate id while a streamed segment is parked, so the "element resolved to 2 elements" race shows up on every run
instead of only on a slow runner. It is the regression guard for #1452 and runs in the normal suite (CI included, no flag):
a shell provider mounted in a dashboard layout whose context value changes during load fails it.

- Run it alone (local stack + :4000 server as above): `npx playwright test --project=chromium e2e/streaming-reveal.spec.ts`.
- Its failure message lists the context probe's records (`ctx-change`, `boundary-reveal`, `history`, `rsc-fetch`), which name
  the provider or router action that client-renders the parked boundary. The same probe runs in any spec with
  `E2E_CTX_PROBE=1` (default off).
- `E2E_NO_MINIFY=1` at BUILD time (read by `next.config.ts`) keeps the client bundle's component names, so the records are
  readable in a production build (`next start`). Set both flags in `e2e/fixtures/test-env.sh` on a throwaway branch to run
  them in CI (the e2e workflow has no input for them).
