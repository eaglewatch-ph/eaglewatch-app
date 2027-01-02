## Architecture invariants — get these wrong and things break

<a id="a1"></a>

### 1. Two domains: `guard_*` vs `sa_*`

Parallel report tables for guard-side vs SA-side data — similar-looking but
**not interchangeable**: sound-off = `guard_soundoffs` vs `sa_soundoffs`;
inspections are SA-only (`sa_inspections_sp`); UIRs are guard-only
(`guard_uirs`). The classic mistake: selecting a column that lives on the
*other* table (e.g. `status` on `guard_soundoffs`) — PostgREST returns `[]`
silently. **If a SELECT returns 0 rows when you expect data, first check the
column exists on that table.**

<a id="a2"></a>

### 2. `dtr_entries` is derived from `guard_soundoffs`

A trigger (`upsert_dtr_from_soundoff()`) upserts `dtr_entries` from
`guard_soundoffs` — **soundoffs are the source of truth**. Fix a wrong DTR
cell by editing the soundoff (`editGuardSoundoffWithReason`); `editDtrEntry`
is the fallback only for cells with no underlying soundoff. → skill
`eaglewatch-dtr-dmc`.

**Typed hours always stay** (owner 2026-12-30). On a hand-edited record that has
its hours (`manually_edited_at IS NOT NULL AND COALESCE(hours_rendered,
hours_worked) IS NOT NULL`, which includes a hand-set day off, absence or leave)
a late Start or End changes neither the hours nor the confirmation: the report is
saved as a sound-off and logged `kept_prior` in `dtr_source_conflicts` (that line
shows the clock hours, `hours_worked`, not the typed ones). An End still
completes a hand-edited record that has no hours, logged `overwritten`. A
Day-Off changes no hand-edited record (hours or not) and is logged `kept_prior`,
except on a hand-set day off, which agrees with it (when its source is
`soundoff` and the DAR does not own the day; otherwise it is still logged).

**Exception — DAR sites.** At a detachment that owns its hours in the DAR
(`dar_owns_hours(detachment, date)` — a current `detachments.dar_owns_hours_from`
or a closed period in `detachment_dar_hours_history`), **only the DAR writes
`dtr_entries`**: `apply_soundoff_to_dtr` never writes onto an owned cell, and a
database guard refuses direct session writes of hours there. Sound-offs are
evidence, the DMC suggestion and the conflict check (`lib/dmc/dar-source.ts`).
Fix a wrong cell there by amending the DAR (or the DMC conflict panel's "Use
sound-off"). → skills `eaglewatch-dtr-dmc`, `eaglewatch-dar`.
- **Clock vs counted (DAR cells).** `hours_worked` = time on duty, `hours_rendered` = counted: where the DAR owns the hours (`dar_owns_hours`), capped at
  the IDOF scheduled hours plus the extra of a FINAL, fully acknowledged Beyond 12 report for that guard, site, date and shift (`dar__credited_hours`); no
  IDOF, or a date the DAR does not own = the clock. An acknowledgement or reopen (the cell's own site and shift) and the admin Recalculate re-count the cell,
  never in a closed pay period (an unchanged DAR re-save keeps its hours there) and never a hand-edited one. `is_extension` is judged from the clock. The DMC
  conflict check and its resolution snapshot compare the time on duty (`darCellFacts`, `resolve_dtr_conflict`).

**Typed hours keep the confirmation.** A staff edit of a sound-off (`edit_guard_soundoff_locked`) un-confirms the anchored cell, except one whose hours
staff typed (`manually_edited_at` set and `hours_rendered` or `hours_worked` not null): those hours do not change with the edit, so it stays confirmed.

#### The timesheet (McDonald's DTR page): a separate record beside `dtr_entries`

`securityassistant/mcdonalds/daily-time-record` settles and checks a half month (1-15, 16-end) of guard hours per store. It **never writes
`dtr_entries`**: saved days live in `timesheet_*` tables.

- **One read, one stamp.** `timesheet_read` returns a store's half month from one snapshot, with a stamp of it. Sessions and anon hold nothing on the
  tables; `service_role` only reads them.
- **Every write is a `service_role`-only function.** Those that settle, answer, check or copy hours take the stamp and answer `changed` when the
  facts moved (take back, undo, adding or removing a guard and the compare switch take none). The app gates first and passes the gate's user id as the actor.
- **"Above the order" belongs to the shift**, never to one guard: the limit is the larger of the order and what office approved for that date and
  shift, and hours above it are in no total.
- **Look again is worked out, never stored:** what a save saw is compared with the records now (`lib/timesheet/day-state.ts`).
- **The browser sends intent only** (guard, date, hours, reason, what the page showed). The action reads the facts again and builds the rest; what goes
  back is an allowlist (`toView`).
- **Copy only from a checked store** that is not a compare store, and the text leaves the server only on that press (`takeCopy`).
- **The client's facts** (order lengths, rounding, sheet columns) live only in `lib/timesheet/config.ts`; `timesheet_clients` says which clients have
  the page. No client name in a table or function.

<a id="a3"></a>

### 3. Required headcount = IDOF, not `detachments.ds_count`

`ds_count` / `ns_count` are static integers that lie. Authorized headcount
lives in `idof_entries` (DOW-keyed, date-ranged, signed, multi-line);
augmentations and temporary reductions are signed `temporary` lines (read with
`authorizedGdsForDateWithTemp`; the old per-date `detachment_augmentation_counts`
overlay was dropped in `20260717160000`). Read it through
**`authorizedGdsForDate`** (see Where things live). Which source decides is
a per-STORE rule that ignores dates: `idofCoversStore(idofs)` (any PERMANENT IDOF
row with a per-day count in either shift, ended or not-yet-started included) makes
the IDOF the source for both shifts on every date, and a date it does not cover
reads 0 from the ledger. A store with only TEMPORARY rows (augmentation /
reduction) or none uses the saved `ds_count` / `ns_count` plus the live
temporary delta on the date (augmentation +, reduction −, clamped at 0 per shift:
`staticGdsWithTemp`). Readers that apply this: the admin stores list (active
branches only), the inspection list, the sound-off required figure, DAR and the
store form, plus every other operational TS reader through ONE helper,
`countLedgerForStore(idofs, { id, ds_count, ns_count, status, start_date }, covered)`. For an
ACTIVE store no permanent IDOF covers (`covered` false) with a saved count > 0 it
adds a stand-in PERMANENT `increase` row (saved counts on every weekday, id
`saved-count:<store>`, starting at the store's `detachments.start_date`, NULL = every
date, no end date; #2386); every count helper then gives the rule's answer. The stand-in
feeds COUNTS only: windows, rates, drift, hours and every IDOF row list take the REAL
rows (the helpers drop it defensively). `covered` is `idofCoversStore(rows)` when the
reader's IDOF read has no date filter, else `loadPermanentCoverage` (`lib/idof/`,
date-free). Readers on it: the sound-off grid membership and its hidden-stores alert,
the McDo / Planet Sports manpower pages and their link list (`loadManpowerListedIds`),
guard-manpower, the DAR list (via `darAuthorizedForDate`, shared with both DAR pages),
`understaffed`, the SA coverage sparkline, the coverage notification snapshot, the
detachment health card, fill rate, store-shifts rows / rollup, the store-shifts DQ fix
flow's live test (`load-dq-fix-context`; its hours stay real), unmanned gaps, the
coverage hub's pool figures, pins and drawer (`savedCount` note), the roster matrix and
the showcase pool. SQL mirror: `compute_demand_snapshot` and `authorized_guards_on_date`
carry the same stand-in as an inline `saved_count_standin_rows` CTE (migration
`20261222100200`; parity fixtures in `lib/demand/__fixtures__/pool-fixtures.json`).
Ledger-only ON PURPOSE (a saved count has no hours, or they are billing/proposal
figures): billing / allowance (`lib/allowance/pool-scope.ts`), the IDOF KPI, post
proposals, the IDOF-mismatch widgets, `manhour-change-without-idof`, store-shifts
`auth-cohort` / `auth-view`, prescribed-hours SQL and the man-hour deviation report.
`augment_count` is added only by the inspection list, and the saved counts are never a per-date fallback
for a store a permanent IDOF decides. `requiredGuardsForDate` is the ledger's day
+ night effective sum; `requiredGuardsForStore` picks ledger or saved counts per
the rule. DAR (pages and `submit-core`) has one exception, `idofSourceForDate`:
a work date BEFORE the store's earliest PERMANENT IDOF start still uses the
saved counts plus the live temporary delta (its first IDOF has not taken effect,
so submissions and amendments stay allowed); an ended permanent IDOF still reads
0. Sound-off, the stores list and the inspection "Unguarded Posts" list (decided
over the whole week, not today's weekday, permanent + temporary netted jointly)
follow the plain per-store rule. → skill
`eaglewatch-clients-detachments`.

<a id="a4"></a>

### 4. `sa_inspections_sp.store_id` actually references `detachments`

Historical naming — the FK points to `detachments(id)`. Embed via
`select('..., detachments(name)')`, NOT `stores(name)` (silently null).

<a id="a5"></a>

### 5. PHT timezone everywhere

Asia/Manila (UTC+8, no DST). Every date/time operation goes through the helpers in
`lib/datetime/` — never hand-roll `new Date()` math: `phtLocalToIso` to
store a typed date+time, `isoToPhtLocal` to show it in an edit form,
`phtDayBoundsUtc` for a PHT-day range (a naive `${date}T00:00:00Z` /
`T23:59:59Z` bound drops the first 8h of the day — `npm run lint:day-bounds`
blocks new ones), the noon-anchored `YYYY-MM-DD` helpers for `date` columns.
Shifting a `YYYY-MM-DD` goes through `addDaysPHT` / `addMonthsPHT` / `addYearsPHT` /
`eachDayPHT` / `mondayOfWeekPHT` — never `setUTCDate`/`setUTCMonth`/`setUTCFullYear`
on a parsed day (an iPhone throws on an impossible day where V8 rolls over).
**Enforced by `npm run lint:date-math`** (opt-out `// date-math-ok: <why>`).
"Today" is `todayPHT()` / `addDaysPHT(todayPHT(), n)` (or `useToday()` in
client render) — never `new Date().toISOString().slice(0, 10)` or a
`getFullYear()`/`getMonth()`/`getDate()` of a now-Date (the server's zone is
UTC), which are yesterday from 00:00 to 08:00 PHT. **Enforced by `npm run lint:utc-today`**
(opt-out `// utc-today-ok: <why>`).
A server `page.tsx` / `layout.tsx` reads "now" through `getRequestNow()` /
`getRequestTodayPHT()` (`lib/datetime/request-now.ts`, React `cache()`'d) — one
instant per render, so the layout and a page streamed under it can never
straddle PHT midnight onto two different days. So does every loader / server
component a page reaches (no zero-arg `todayPHT()` in the server render graph;
a module a `'use client'` file can also reach takes a required `today`
parameter instead). **Enforced by `npm run lint:request-now`** — pages/layouts
plus the render-path modules (opt-out `// request-now-ok: <why>`).
Formatting needs `timeZone: 'Asia/Manila'` (`npm run lint:tz`).
A time zone satisfies `lint:tz` only. A date **and** a time in one string goes through
`formatPhtDateTime(value, preset)` (`lib/datetime/pht-datetime.ts`; on-screen text uses `<PhtDateTime>`, and a date-only / time-only value from `formatDatePHT` / `formatTimestampDatePHT` / `formatPhtTimeIso` uses `<PhtDate>` / `<PhtTime>`) — never one
`toLocaleString` / `Intl.DateTimeFormat` call carrying both date and time fields, a
`toLocaleString` whose options name no date or time field (its default is date+time, e.g.
`{ timeZone }` or `{ timeZone, hour12: false }`), or an option-less `toLocaleString()` on a
Date: Safari on every iPhone joins the halves with " at " where the server prints ", " →
hydration error 418 on iOS only. A Date turned into text (`${d}`, `String(d)`, `d.toString()`) or a
date-library import is banned too: both print in the runtime's zone/engine format and bypass the
presets. **Enforced by `npm run lint:datetime-join`** (checks.yml
+ pre-push; options it cannot read are flagged too); opt out with
`// datetime-join-ok: <reason>` on the line or the comment line directly above (`tz-ok`
does not exempt it). Safari parity for every preset: `npm run test:webkit-datetime`.
A `'use
client'` file must not READ the clock at render time either (a
useState/useMemo/useRef/useReducer initializer calling `Date.now()`,
zero-arg `new Date()`, `todayPHT()` or zero-arg `phtNowLocal()`) — the
server renders in UTC on Vercel and the browser in the device's own
(sometimes skewed) clock, so the two disagree → React hydration error #418.
Thread a server-computed value down as a prop instead (`lib/datetime/today-
context.tsx`'s `<TodayProvider>`/`useToday()`, mounted once in
`app/dashboard/layout.tsx`, or a page-specific `nowMs`/`today` prop like
`DARForm`'s). The same failure shows up one level removed as a clock-reading
PARAMETER DEFAULT (`phtNowLocal(nowMs = Date.now())`) or BODY FALLBACK
(`opts.now ?? Date.now()`) in a module a client file imports, directly or
transitively — make the parameter required and pass the value from the call
site — and as a clock-seeded LOCAL handed to a hook (`const today = new
Date()…; useState(today)`). **Enforced by `npm run lint:clock-render`**
(no baseline; opt out in place with `// clock-render-ok: <reason>` for a
component that only ever mounts after a click, never during SSR/first
hydration). → skill `eaglewatch-datetime` (which helper for which case, the
failure modes).

<a id="a6"></a>

### 6. Three Supabase clients with strict separation

`lib/supabase/client.ts` (browser, anon) · `server.ts` (server components /
actions, cookies) · `admin.ts` (service-role, **server-only — never import
from anything that ships to the browser**).

<a id="a7"></a>

### 7. Server actions return a discriminated result

`Promise<{ ok?: true; data?: T; error?: string }>`. User-facing errors short
and actionable; **never expose stack traces**. When wrapping the body in
try/catch, re-throw `NEXT_REDIRECT` errors (digest starts `'NEXT_REDIRECT'`)
so `redirect()` still works.

<a id="a8"></a>

### 8. Scope + period-lock on every DMC write action

Writes to `dtr_entries` / `guard_soundoffs` from staff portals MUST call
`requireSAScope()` + `getAccessibleDetachmentIds()` (intersect with the
requested set) + `periodLockState()` + `periodLockMessage()` (fail-closed) for non-admins — all in
`lib/dtr-scope.ts`. → skill `eaglewatch-dtr-dmc`.

<a id="a9"></a>

### 9. Operational dropdowns hide inactive entries by default

Use `EmployeePicker` / `DetachmentPicker` (→ `searchEmployees` /
`searchDetachments`); both default `activeOnly:true` and take a `statusIn`
whitelist — `EMPLOYEE_ASSIGNABLE_STATUSES` for assignment / new-movement / AO
forms, `EMPLOYEE_OUT_STATUSES` for back-to-duty / disciplinary,
`activeOnly:false` only for master lists / nav / accounting. Never roll your
own `<select>` over a full employee/detachment SELECT (~11k / ~630 rows).
Status sets: `lib/employee-statuses.ts`, `lib/detachment-statuses.ts`
(active detachment = `DETACHMENT_ACTIVE_STATUSES`). → skill
`eaglewatch-employees-profiles` (picker cheatsheet + the status-set table).

<a id="a10"></a>

### 10. Guard Movements — one entry point, canonical status keys

All `guard_movement_reports` writes go through `submitMovement`
(`lib/movements/submit.ts`) — direct INSERTs skip the unified audit +
`employees.status` sync. Canonical keys (DB CHECK form): `backout` /
`resigned` / `dismissed` — NOT `back_out` / `resignation` / `dismissal`; UI
labels via `lib/movements/labels.ts`. → skill `eaglewatch-movements`.

**Lock order (movement funnel vs store termination, #1778):** every writer that
can put a guard on a store locks **guard row (`employees`) → store row
(`detachments`, `FOR SHARE`, via `gm_closed_store_conflict`) → movement row**
(`gm_return_borrowed` takes its loan row before asking the helper: guard → loan
→ store, harmless because the guard row always comes first);
writers never take the store-group advisory lock. A termination
(`set_detachment_status`) takes the advisory lock, then the store rows `ORDER
BY id FOR UPDATE`, and never touches `employees`, so the only wait edge is
termination → writer's share lock (no cycle). A new writer must keep this
order and the function-level `lock_timeout = 5s`; a timeout/deadlock is a
rolled-back, retryable "busy", never a partial write. Proofs:
`scripts/sql-arms/20261111210000-closed-store-race.mjs`.

<a id="a11"></a>

### 11. `sa_store_assignments` is auto-mirrored — don't write to it directly

Synced from `detachment_supervisors` by DB triggers. **Write to
`detachment_supervisors`; the trigger propagates** — direct writes get
overwritten or desync. A few orphan rows exist (stores with `detachment_id
IS NULL` can't mirror) — read defensively. → skill
`eaglewatch-clients-detachments`.

<a id="a12"></a>

### 12. Guard Requests — state machine, deferred materialization

Supervisor approval workflow (VL / Swap DO / Consecutive DO / Transfer).
Every `guard_requests.status` change goes through `transitionStatus`
(`lib/guard-requests/status-transitions.ts`) — never a direct UPDATE.
**Approval does NOT change `employees.status`**: the daily materialization
cron flips it and creates the movement on `start_date`, and the route (not
the RPC) fires the notifications; cancelling a materialized request reverts
both. Client panels call the `decision-support-actions.ts` layer only.
→ skill `eaglewatch-guard-requests` (cron, layering, `recipientsForEvent`).

<a id="a13"></a>

### 13. DAR coverage windows + deadline status

Coverage in `dar_supervisor_coverage` — use `lib/dar/coverage.ts:isCovering`,
don't read raw. Status precedence lives in `deriveStatus`
(`lib/dar/list-dar-rows.ts`) — don't reorder it. Gated per detachment by
`detachments.is_dar_enabled`. → skill `eaglewatch-dar`.

- A site with DAR on keeps at least one active post (20270317100000): `detachments_dar_needs_post_trg` refuses switching DAR
  on, or a start date, with none; the deferred `zz_detachments_dar_needs_post_ins_trg` refuses a new site with DAR on and no
  post at commit; the deferred `zz_detachment_posts_keep_one_for_dar_trg` / `_del_trg` refuse removing the last one. Fixtures:
  insert the site and its posts in one transaction, or insert with DAR off and switch it on after the posts. Clean-ups:
  delete the site (posts cascade) or turn DAR off before deleting its posts.

<a id="a14"></a>

### 14. Payroll periods — `start_date`/`end_date` + 2027 B2 SA exception

`payroll_periods` uses `start_date` / `end_date` (**NOT** `cutoff_*`). All
lookups go through `lib/payroll/periods.ts`: seeded rows for ≤2026;
`computePeriodForBatch` for 2027+ **except B2 (SA), which throws** (fall back
to seeded rows). Never use raw dates. → skill `eaglewatch-payroll-periods`.

<a id="a15"></a>

### 15. Biometric reconciliation → IAS draft

Pipeline `biometric_scans → biometric_scan_events → biometric_violations`
(`lib/biometrics/`; **dedup before insert** — vendor CSVs repeat scans). To
escalate, build an `IasRecordDraft` via `escalate-to-ias.ts` and use the
existing IAS create flow — **never INSERT `ias_records` directly** (skips
audit + blotter sequencing). → skill `eaglewatch-biometrics-ias`.

<a id="a16"></a>

### 16. Reapplied employees — match by name, never auto-update guard_code

Employees who reapply get a fresh `guard_code`; the old one persists in
external sources. Match external rows by `guard_code`, then
`previous_guard_codes`, then `full_name`. **Never auto-update DB `guard_code` from an external source** —
the DB is canonical. → skill `eaglewatch-employees-profiles`.

<a id="a17"></a>

### 17. Admin RBAC v2 — action axis + cached access snapshot

`getAdminAccess()` (`lib/admin-rbac/access.ts`) is the single
React-`cache()`'d entry; gate with `requireAdminSection(key)` (view) /
`requireSectionEdit(key)` (write) / `requireSuperAdmin()` from
`lib/admin-rbac/require.ts` — never query `admin_section_restrictions`
directly. `super_admin` + `department_manager` bypass classification; an
empty matrix is permissive. Two traps: (1) a gated NavGroup's view-gate lives
in its `layout.tsx` — **relocating a page must carry the gate**; (2)
restricting which *columns* a role may UPDATE needs a BEFORE-UPDATE trigger
on the JWT `role` claim — a column GRANT is a no-op here (the one exception is a SECURITY INVOKER guard like `detachments_guard_sa_columns`, which must branch on `current_user`: JWT claims persist inside definer RPCs, so a claim-based invoker guard would block them; DEFINER guards keep the claim rule). → skills
`eaglewatch-admin-rbac` / `eaglewatch-manhour-crosscheck`.

<a id="a18"></a>

### 18. Retired-but-kept roles: `admin`, `discipline_officer`

Both are retired (not in `OPERATIONAL_ROLE_VALUES`, so not assignable in
Manage Users) but **stay in the `UserRole` union**. **`admin`** is still injected by
`mergeAdminRoles()` into every super admin / department manager because the legacy RLS policies listed
in `docs/rls/admin-tier-baseline.json` (155 literal ones after batch B2, M2 and #1855; 307 on 2026-10-12; no policy reaches `'admin'`
through a legacy function today; batches B3–B5 take it to 0) still check the literal. **Gate new policies on
`(SELECT public.is_admin_tier())`, never `ARRAY['admin']`** (`has_admin_tier_role(roles)` for an explicit actor or
candidate); enforced by `npm run lint:rls-admin-tier`, and `profiles_elevated_implies_admin` refuses an
elevated profile without `admin` until the injection retires. App-code role checks go through
`isAdminRole()` (admin tier = admin / super_admin / department_manager);
`lib/__tests__/admin-role-no-literal-check.test.ts` blocks new literal `'admin'` checks (opt-out marker
`// admin-literal-ok: <reason>`). `discipline_officer` is kept for IAS signer
columns and role-home cards. Rules: keep both in the union, in every `Record<UserRole, …>` map in
`lib/roles.ts`, and preserved by `withPreservedRbacRoles` on every profile save. No other role is a
candidate (audited 2026-06). → skills `eaglewatch-admin-rbac`, `eaglewatch-db-changes`; guards and
snapshot: `docs/rls/README.md`.


Relocation note: “Where things live” refers to [the path map](where-things-live.md#where-things-live).
