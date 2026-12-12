# Local render fixtures: AI grammar review

Committed, deterministic fixtures for the AI grammar pages, seeded into a PRIVATE local Supabase stack only. They never cause
a model call. PR 3d-1 added the UIR fixtures (panel, filter chip, day editor, Approved rates, coaching links); **PR 3d-2** adds
the filing-only fixture (U8), 135 filler pending UIRs (whole-section filter and paging), the critical-incident fixtures
(per-SA stats columns, coaching page) and a fixture-owned store under the McDonalds client, so the Approved and Compliance
pages render rows without manual setup. **#1650** closes three render gaps found by the PR 3d-2 check: the CIs now sit on a
fixture-owned detachment under McDonalds (client-scoped CI pages show them), an Other Clients store with a Compliance
shortfall row and a suggestion-bearing UIR, and a second McDonalds Compliance guard so "AI review first" visibly reorders rows.
They plug into `FIXTURE_SETS` in `ai-grammar-seed.mjs`.

## When to run

Before a browser render check of the AI grammar UIR pages, against `<worktree>.stack` (never `e2e-ci` /
`eaglewatch-pipeline`). Re-running is safe: every run first deletes the fixture rows, children first, then re-seeds.

```sh
source <worktree>.stack/env.sh                      # keys, E2E_TEST_* ids, NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:<private api port>
node scripts/render-fixtures/ai-grammar-seed.mjs --switches pilot
```

| Flag | Effect |
| --- | --- |
| `--switches pilot\|on` | writes the private stack's `uir_review` and `ci_review` switch rows |
| `--pause-budget` / `--resume-budget` | sets the budget cap to $0 (review paused) / back to $50 |
| `--seed-unchecked` | also seeds U7 (no checks). Refused unless `--pause-budget` comes with it |
| `--dry-run [--json]` | runs the guards, prints the fixture table, writes nothing |
| `--clean` | removes every fixture row, children first |
| `--print-delete-tables` | prints the delete list (input of the SQL proof below) |

The script prints the target URL and project first, then the dev-server env lines. It refuses (exit 2, before any network or
DB call):

- a non-local URL (host must be exactly `127.0.0.1` / `localhost` after URL parsing, so `127.1` becomes `127.0.0.1`, `[::1]` and
  `user@host` tricks are refused or judged by the real host and port; no port means 80/443 and is refused);
- **a port that is not THIS worktree's own private stack** (positive check): the URL port must equal the `[api] port` in
  `<git toplevel of the cwd>.stack/supabase/config.toml` (e.g. `.../agent-ai-grammar-review-polish.stack/supabase/config.toml`).
  A missing or unreadable file, or no `[api]` port in it, is also a refusal. Run it from the worktree root;
- a shared stack port, which wins even over a match: 54321 and 55321 (`e2e-ci`), 57301 (`eaglewatch-pipeline`), and any port
  in `.verify/supabase-workdir/supabase/config.toml`;
- any `ANTHROPIC_API_KEY` or `ANTHROPIC_API_KEY_UIR` (the optional separate UIR key) except the stub `sk-ant-fixture-never-sent`.

## No paid call

Start the render dev server (from this worktree, on its own port) with:

```
ANTHROPIC_API_KEY=sk-ant-fixture-never-sent     # makes the app treat the feature as configured
ANTHROPIC_BASE_URL=http://127.0.0.1:9           # a closed local port: even a bug cannot reach Anthropic
```

Why nothing can be sent: every ordinary fixture has a cached check for every field, so nothing is `needs_check`; U7 is the
only unchecked one and reserves first, and the paused budget answers `paused` before the model client exists; the base URL
fails any stray attempt locally. Still assert in the render check that the browser network list and server log show no
request to a non-local host.

## Fixtures (dates: inside the last 30 PHT days, computed with the repo's PHT helpers)

Open `<dev server>/dashboard/reports/securityassistant/uir/<id>` (detail) or `.../uir/guards/<guard>/day/<date>` (day editor,
printed by the script). Ids are `e3d00000-0000-4000-8000-01` + 10 hex digits.

| Key | Id suffix | Status | What it shows |
| --- | --- | --- | --- |
| U1 | `...010000000001` | pending | suggestions on WHAT + ACTIONS TAKEN only (nudge names two fields, chip "2 AI suggestions") |
| U2 | `...010000000002` | pending | suggestions on every field incl. HOW (panel, filter chip, HOW on the day editor) |
| U3 | `...010000000003` | pending | every cached check unchanged ("no corrections needed", no chip) |
| U4 | `...010000000004` | pending | CRLF text in every field; ONE real fix on CRLF text (WHAT, pending count 1); WHERE is "no corrections needed" on its CRLF text (a newline-only suggestion is a state prod cannot hold, so none is seeded) |
| U5 | `...010000000005` | for_revision | reviewer notes; one suggestion on WHY |
| U6 | `...010000000006` | approved | WHAT + ACTIONS TAKEN accepted from AI (`ai_approved` history, narrative rev 1): Approved dashboard "Accepted" |
| R1-R5 | `...010000000015` to `...19` | approved | checked UIRs with a mix of none / proposed / accepted, so the guard crosses the >= 5 checked rates threshold |
| U7 | `...010000000007` | pending | NO checks (a real "needs_check"); with `--pause-budget` for "Check again while paused" |
| U8 | `...010000000008` | pending | FILING-stage checks only (run stage `filing`, `filing_token` kept, `report_id` bound) with "Keep mine" decisions on WHAT + WHY: it must appear in the queue's "AI suggestions" filter |
| F001-F135 | `...010000000064` to `...0100000000ea` | pending | filler pending UIRs (created_at descending, a day or more old, so they queue behind U1-U4 / U8). Suggestions only on F076, F091 and F111, i.e. queue positions 82, 97 and 117 of the default order on an otherwise empty queue (each other pending UIR on the stack adds one), so the whole-section filter has to look past the first page. Every field is cached |
| U9 | `...010000000009` | pending | a second McDonalds Compliance guard (**AI Fixture Guard McDonalds Two**): ONE pending UIR **today** with suggestions on WHAT + HOW. Compliance row "Shortfall" with the "AI review" marker |
| O1 | `...01000000000a` | pending | **Other Clients** section: pending UIR today by **AI Fixture Guard Other Two** at the Other Clients store, suggestions on WHY + ACTIONS TAKEN (marker "AI review" on the Other Clients Compliance page; chip "2 AI suggestions" in its queue) |
| C1-C11 | `e3d00000-0000-4000-8000-04...` | pending / approved | resolved critical incidents (on the fixture detachment *AI Grammar Fixture Detachment*, client McDonalds) of THREE Security Assistants: **3** (E2E Security Assistant), **6** (E2E Peer SA) and exactly **2** (E2E Palette SA; counts, not percentages). All nine CI narrative fields cached; a mix of proposed / unchanged; `ai_approved` history on C3, C6, C8, C11. Per-SA rates (checked / proposed / accepted): SA 3 = 3/2/1, SA 6 = 6/4/2, SA 2 = 2/2/1 |

U1-U6, R1-R5, U8 and the fillers give the E2E guard 147 checked UIRs (U9 and O1 belong to the fixture-owned guards). Accepted fields are inserted with the original text and moved to the
corrected text, so the trigger's rev bump and the `ai_approved` history agree; each accepted field also keeps an unchanged
cached check on the new text.

### Pages to open (dev server on this worktree, signed in as the E2E admin)

| Page | URL | What the fixtures give it |
| --- | --- | --- |
| Queue + "AI suggestions" chip | `/dashboard/reports/securityassistant/uir` | 141 pending fixture rows (plus any other pending UIR on the stack); the chip filter must list U1, U2, U4, U8, U9 and the three fillers (8 rows) |
| Approved | `/dashboard/reports/securityassistant/uir/approved` | 6 approved UIRs (U6, R1-R5) for the McDonalds section, AI rates for the guard |
| Compliance | `/dashboard/reports/securityassistant/uir/compliance` (default date = today) | two rows: *E2E Test Guard* (start sound-off today, no UIR, "No UIR", unmarked) first, then *AI Fixture Guard McDonalds Two* (one UIR today with suggestions: "Shortfall" + the "AI review" marker). Ticking "AI review first" moves the marked guard to the top. Pick the date of U1 (2 days ago) for the E2E guard's compliant row |
| Other Clients queue | `/dashboard/reports/securityassistant/other-clients/uir` | O1 (pending, with suggestions) |
| Other Clients Compliance | `/dashboard/reports/securityassistant/other-clients/uir/compliance` (default date = today) | *AI Fixture Guard Other One* (start sound-off today, no UIR: "No UIR", unmarked) first, then *AI Fixture Guard Other Two* (O1 today: "Shortfall" + "AI review" marker); "AI review first" reorders them |
| CI stats | `/dashboard/reports/securityassistant/critical-incident/stats` | per-SA AI columns (last 30 days); the default McDonalds client scope now includes the CIs |
| SA coaching | `/dashboard/reports/securityassistant/critical-incident/stats/sa/<sa id>/coaching` | SA ids: `e2e0e3b0-0000-4000-8000-00000000000a` (3 CIs), `...00b` (6 CIs), `...0f1` (2 CIs); the script prints each link |
| CI detail | `/dashboard/reports/securityassistant/critical-incident/<id>` | ids `e3d00000-0000-4000-8000-04` + 10 hex digits (printed) |

### What Approved and Compliance needed (the "without manual setup" item)

The shared E2E detachment has no client, and the guard has no store, so both pages (hard-scoped to a client section) rendered
nothing. The Approved page reads `guard_uirs.client_id` (derived by trigger from the store, else the store's detachment, else
the UIR's detachment); Compliance reads `v_uir_shortfall_daily`, which is built from start sound-offs (`store_id` and
`detachment_id` on the sound-off) and takes its `client_id` the same way. The fixtures therefore own one store,
**AI Grammar Fixture Store** (`e3d00000-0000-4000-8000-100000000001`), with `client_id` = the McDonalds client (found by name,
read only), and every fixture UIR, CI and the two start sound-offs (today and U1's day) point at it. No shared E2E row
(detachment, guard, client, SA employees) is modified, so there is nothing to restore: deleting the store, the sound-offs
and the report rows is the whole undo. The store deliberately has no detachment (a store with one makes
`trg_sync_sa_store_assignments_store` write `sa_store_assignments` rows). The seed refuses, before any write, when the
McDonalds client or one of the three E2E Security Assistant employees is missing on the stack (run `node e2e/fixtures/seed-db.mjs`).
Each sound-off makes `trg_upsert_dtr` write a `dtr_entries` row for the fixture store; deleting the sound-off re-derives
and removes it (the counts query below includes it).

**#1650 additions (all fixture-owned, fixed `e3d00000-0000-4000-8000-...` ids, shared E2E rows still only read):**

- *CI client.* The CI pages scope by the client of the CI's **detachment** (`ci_stats` joins `sa_critical_incidents.detachment_id`
  to `detachments.client_id`), and the shared E2E detachment has none, so client-scoped CI pages showed nothing. The CIs now
  point at **AI Grammar Fixture Detachment** (`e3d00000-0000-4000-8000-120000000001`, area NCR, client McDonalds). UIRs keep the E2E
  detachment: their client comes from the store.
- *Other Clients.* The catch-all section is every client except McDonalds and Planet Sports. **AI Grammar Fixture Store (Other
  Client)** (`...100000000002`) belongs to the E2E seed's ordinary client **E2E Palette Client** (read by name; the seed refuses
  with a hint to run `seed-db.mjs` if it is missing). Guards `...130000000002` (*Other One*) and `...130000000003` (*Other Two*) both have a start
  sound-off there today; Other Two also has O1 (pending, suggestions), so the Other Clients Compliance page shows one
  "No UIR" row and one marked "Shortfall" row.
- *Sort.* Compliance rows come from `v_uir_shortfall_daily` (SELECT DISTINCT, so in guard_id order). The marked guards' ids sort
  AFTER the unmarked ones (`...130000000001` *McDonalds Two* after the E2E guard `e2e0...`; Other Two after Other One), so the default order
  is unmarked first and "AI review first" visibly reorders both boards. A unit test pins that order.
- *Guards.* The three guard employees (`...130000000001`-`03`) are synthetic (names "AI Fixture Guard ..."), have no detachment
  (no roster headcount change) and are deleted after everything that points at them.

## Cleanup after interactive use

`--clean` (and every re-seed) deletes by the fixed id prefix, children first: `ai_grammar_filing_decisions`,
`ai_grammar_rejections`, `report_text_history` (by check OR report: apply / reject / narrative edits made during a render
check write rows with a null check), `ai_grammar_apply_ops`, `ai_grammar_checks`, `ai_grammar_runs`,
`ai_grammar_filing_tokens`, `uir_share_tokens` + `ci_share_tokens`, `audit_log` (resource_id is a fixture UIR / CI or one of
its share tokens, or metadata `uir_id` / `critical_incident_id` is a fixture one), then `guard_uirs` + `sa_critical_incidents`,
`guard_soundoffs`, the fixture `stores` rows and finally the fixture guard `employees` and the CI `detachments` row. Checks and runs
created while using the fixtures are found by `report_id`. Not covered: bulk-action audit rows (their `metadata.ids` array
can mix fixture and other ids), and the `uir_review` switch / budget rows (set them back with `--switches` /
`--resume-budget`). If `audit_log` ever blocks DELETE for service_role the script stops; it never disables a trigger.

Prove nothing is left (all 0):

```sh
docker exec -i supabase_db_<project_id> psql -U postgres -d postgres -f - < scripts/render-fixtures/ai-grammar-counts.sql
```

## Proofs

- `npx vitest run scripts/render-fixtures`: builder, guards, cleanup order against a stand-in that enforces the real FKs.
- FK inventory (runs on the private stack; walks `pg_constraint` from `ai_grammar_checks`, `ai_grammar_runs`,
  `ai_grammar_filing_tokens`, `guard_uirs`, `sa_critical_incidents` and fails if any referencing table is missing from the delete list;
  for the fixture-owned `stores` and `guard_soundoffs` it fails on any table with a blocking NO ACTION / RESTRICT foreign key that is missing;
  for the fixture-owned `employees` and `detachments` (dozens of blocking children no fixture touches) it fails when any blocking-FK
  table outside the list holds a row pointing at a fixture id, so run it while the fixtures are seeded):

```sh
node scripts/render-fixtures/ai-grammar-seed.mjs --print-delete-tables   # -> comma list
docker exec -i supabase_db_<project_id> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -v delete_tables="<that list>" -f - < scripts/test_ai_grammar_3d_fixtures.sql
```
