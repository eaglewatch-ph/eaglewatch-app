## Common commands

| Command | Purpose |
|---|---|
| `npm run dev` | Dev server on port 4000 (Turbopack) |
| `npm run build` | Production build (queues like `typecheck` locally; Vercel/CI skip the queue) |
| `npm run test` / `npm run test:run` | Vitest. A full local run (no file filter, or a directory/pattern) also reserves room in the heavy-check queue and caps workers at ~half the cores (`EW_VITEST_WORKERS=N`); a run naming ≤5 test files, `vitest related`, watch mode and CI skip the queue |
| `npm run typecheck` | Type-check (`tsc --noEmit`) — gated in CI by `checks.yml` (its own concurrent `Typecheck + lints` leg beside two Vitest shards). Locally it queues machine-wide: tsc / eslint / `next build` / full vitest each reserve memory + cores (12 GB / 10 cores shared by every worktree; a kernel lock, freed when the check dies) and wait until they fit, printing what they wait on; `EW_HEAVY_QUEUE=0` = off, CI/Vercel skip it — prefer it over bare `npx tsc --noEmit`, which does not queue |
| `npm run lint:hooks` | ESLint, react-hooks rules only (rules-of-hooks + exhaustive-deps) — gated in CI by `checks.yml`. Same queue as `typecheck` |
| `node scripts/heavy-benchmark.mjs` | Measures the real peak memory and cores of tsc / eslint / vitest (`--kinds` adds `build`) when run alone, and prints suggested `costFor` values for the heavy-check queue; quiet machine only (refuses when loaded), changes nothing |
| `npx playwright test` | E2e suite (requires local Supabase or CI env) |
| `npm run db:e2e-ci:catch-up` | Apply main's pending migrations to the shared `e2e-ci` stack without a reset (backs up first, refuses if the stack is busy or this checkout's migrations differ from `origin/main`; `-- --dry-run` shows the plan) |
| `npm run db:e2e-ci:catch-up -- --check` | Read-only for the stack (refreshes `origin/main` with `git fetch`), one line: is the shared `e2e-ci` stack behind `origin/main`? Works from any checkout (also reports this branch's migrations the stack lacks). Exit 0 up to date, 10 behind, 2 cannot tell (also 2 when `supabase/config.toml` does not name `e2e-ci`). Playwright's global setup runs it for local runs against e2e-ci and prints a warning that names `--if-behind` (`E2E_SKIP_STACK_CHECK=1` skips) |
| `npm run db:e2e-ci:catch-up -- --if-behind` | The one command the test-start warning names. From ANY checkout: runs the `--check` logic, then does nothing if e2e-ci is up to date (exit 0) or cannot be judged (exit 2), and otherwise the normal apply with every safety check (busy refusal, backup, verify, PostgREST reload). When this checkout's migrations differ from `origin/main` it applies from a temporary detached worktree at `origin/main` (always removed afterwards). Combine with `--dry-run` / `--allow-busy`; not with `--check` |
| `mcp__plugin_supabase_supabase__apply_migration` | Apply SQL migrations to the live DB (never `supabase db push`); when, and on whose go: "Schema changes" in `schema.md` |
| `mcp__plugin_supabase_supabase__execute_sql` | Local / dev DB queries; on the live project only the guard's catalog look-ups (live reads: `supabase db query --read-only --remote=<ref>`) |

- `next.config.ts` has `typescript.ignoreBuildErrors: true` (stale generated
  types) — don't trust build output for type correctness; `npm run
  typecheck` is the gate and main is at zero errors — keep it there.
- **CI**: [`.github/workflows/README.md`](.github/workflows/README.md) is the
  single list of what runs. No workflow blocks a merge on its own —
  enforcement is `npm run merge` + `scripts/lib/expected-checks.mjs`, so a
  new guard must be registered there or it is advisory —
  `npm run lint:checks` fails the PR if you forget. Six no-secret jobs can
  run on Ubicloud via `vars.CI_RUNNER_*` — README → Runners;
  `npm run lint:runner-policy` guards it. **Open PRs with `gh pr create
  --draft` and keep them drafts while iterating** — the heavy workflows skip
  drafts, and `npm run merge` readies the draft itself. → skill
  `eaglewatch-pr-ci`.
- **Fresh worktree / after pulling `main`**: `npm install` (a real install,
  never a symlinked `node_modules`) and `npm run env:local` (writes a
  local-only `.env.local`) — a missing new dependency fails *page rendering*
  with `Module not found`, not just a type error. Never copy foundation's
  `.env.local`: it holds live keys, which agents never hold, and `verify`
  refuses to run with a live database URL in it. The one exception is an authed
  browser check on real data the OWNER asks for; remove the copy afterwards
  (`rm .env.local && npm run env:local`). → skill `eaglewatch-pr-ci`.

**RSC serialization boundary check.** Passing a **function** as a prop from a
Server Component to a Client Component (e.g. `ColumnDef.field: (row) => …`,
an event handler, or a Client Component reference in a JSX prop like
`CardShell heroSlot`) is not serializable and crashes at SSR render — and
`tsc` + `vitest` both pass. Across that boundary pass **plain data + string
keys only**, or keep the function inside a `'use client'` module. When a PR
introduces a new Server→Client boundary: (1) `npm run build` locally; (2) a
2-tab walk of the affected pages on a Vercel preview.

**Local e2e runs and shared stacks.** `playwright test` needs a :4000 server you
started from your own worktree with `e2e/fixtures/test-env.sh` sourced, and the
server must post-date the stack's last reset/seed. The shared `e2e-ci` stack is
never reset: it gets migrations through `npm run db:e2e-ci:catch-up`, and
resets belong to the verify stack (`eaglewatch-pipeline`) only.
`playwright.config.ts` sets `reuseExistingServer` outside CI, so it silently
adopts whatever already owns the port (wrong branch, wrong backend, wrong auth).
If you cannot prove the server is yours, do not run the suite. Port 4000 is the
only localhost callback in Supabase's auth redirect allowlist
(`additional_redirect_urls` in `supabase/config.toml`), so there is no second
port to use. Every worktree shares the `e2e-ci` stack and the verify stack
`eaglewatch-pipeline` (each worktree's `.verify/supabase-workdir`):
`supabase stop` in any of them stops everyone's, and only the owner stops one.

Relocation note: the CI link above was written relative to the repo root; from this file use [CI workflows](../../.github/workflows/README.md).
