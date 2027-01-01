## Hard rules

Restated from invariants (scannable do-not list):
<a id="h1"></a>

- Don't read `detachments.ds_count` / `ns_count` for required headcount — use `authorizedGdsForDate` (#3).
<a id="h2"></a>

- Don't edit `dtr_entries` to fix a wrong sound-off — edit the `guard_soundoffs` row (at DAR-owned dates, amend the DAR instead) (#2).
<a id="h3"></a>

- Don't add `status` to a `guard_soundoffs` SELECT — it lives on `sa_soundoffs`; PostgREST returns `[]` silently (#1).
<a id="h4"></a>

- Don't assume `sa_inspections_sp.store_id` points to `stores` — the FK is `detachments` (#4).
<a id="h5"></a>

- Don't skip `requireSAScope` / `getAccessibleDetachmentIds` / `periodLockState` in new DMC write actions (#8).
<a id="h6"></a>

- Don't import `lib/supabase/admin.ts` from a client component (#6).
<a id="h7"></a>

- Don't UPDATE `guard_requests.status` directly — call `transitionStatus` (#12).
<a id="h8"></a>

- Don't flip `employees.status` from a request-approval path — the cron RPC does it on `start_date` (#12).
<a id="h9"></a>

- Don't remove a retired-but-kept role from the `UserRole` union or the `lib/roles.ts` maps (#18).
<a id="h10"></a>

- Don't gate a new policy or function on `ARRAY['admin']`; use `(SELECT public.is_admin_tier())` (#18). A policy change regenerates `docs/rls/policies.snapshot.json` (`npm run snapshot:policies`).

Additional traps:

<a id="h11"></a>

- **Never touch `localStorage` / `sessionStorage` / `indexedDB` / `caches`
  directly** — use `lib/safe-storage.ts` (`readStorage` / `writeStorage` /
  `readStorageJson` / `writeStorageJson` / `removeStorage`) for web storage,
  `lib/offline/idb.ts` for IndexedDB, or wrap the access in try/catch. Chrome
  denies **all four on the same origins** when the user or an MDM policy blocks
  "Cookies and site data" for the site, and the **property read itself throws**
  — so `typeof localStorage === 'undefined'` is NOT a guard, that typeof throws
  too. (`'x' in window` is a HasProperty and is safe, but always returns true,
  so it tells you nothing either.)
  A guard in the field hit this on the PWA install banner, which renders in the
  ROOT layout where no nested error boundary exists: every page of the app fell
  through to `app/global-error.tsx`. Storage in this app is always a
  convenience (prefs, drafts, a dismissal flag); nothing load-bearing may
  depend on it. **Enforced by `npm run lint:storage`**, which covers all four
  APIs with a **per-API** call-site floor and a **per-API** fixture — one
  global count would let 200-odd `localStorage` sites mask a `caches` scan that
  had gone blind, and `lib/offline/idb.ts` had to be hardened BY HAND in #1172
  precisely because nothing was watching it. An access that genuinely cannot
  run on a denied origin opts out in place with `// storage-ok: <why>`; the
  reason is mandatory, so the marker cannot become a silent mute. Auth is cookie-based
  (@supabase/ssr), so a guard with cookies blocked cannot sign in at all —
  `components/SiteDataBlockedBanner.tsx` tells them why. It is mounted on the
  two cookie-session entry points (`app/(auth)/login`, `app/auth/training-code`)
  as `variant="card"`, and as `variant="inline"` on `app/dashboard/layout.tsx`
  (covers every signed-in route, supervisors-portal included) and
  `app/offline/page.tsx`. **Adding a new sign-in or offline entry point means
  mounting it there too** — the placements are asserted in
  `components/__tests__/SiteDataBlockedBanner.inline.test.tsx`, which is the
  only thing that reds when a mount is deleted. Note the offline stack is
  IndexedDB and is denied on the SAME origins, so a report filed with no signal
  is refused too. `lib/offline/queue.ts` `enqueue()` therefore maps the write's own
  outcome, `idbPutChecked` (`WriteOutcome` in `lib/offline/idb.ts`), and never
  infers it from a later `openOfflineDB()` probe: `unavailable` with no database ever
  open in this tab (`hadConnection: false`) becomes `QUEUE_UNAVAILABLE`; `unavailable`
  after one had been live (`hadConnection: true`) and `failed`/`connection` (a dead
  connection stayed dead through the one reopen, the write never started) become
  `QUEUE_RETRY` ("try again", #1983; from the second one in a row in the tab, `QUEUE_STUCK`, #2022: "keep this page open and send it when you have signal", never "reload", since a reload offline can drop photos not yet in the draft); `failed`/`quota` or `other`
  (it reached a live database and still failed) become `QUEUE_FULL`;
  `committed` returns. It throws a typed
  `OfflineQueueError` carrying `'QUEUE_UNAVAILABLE'` (blocked),
  `'QUEUE_RETRY'` (transient), `'QUEUE_STUCK'` (transient again) or `'QUEUE_FULL'` (genuinely out of room) — they need
  different advice, and only the transient one is worth an immediate retry. **Every form on
  `submitWithOfflineFallback` must word that throw through
  `offlineSaveErrorMessage` (`lib/offline/offline-save-error.ts`)**, not a bare
  `catch` — all 14 of them once fell into a generic "Something went wrong.
  Please try again.", which invited a guard whose browser blocks site data to
  retry something that can never succeed. Watch the wider trap there: a thrown
  constant is not a message. `QUEUE_FULL` had a comment claiming callers
  surfaced "Storage full" and **no caller ever did** — `git grep` the string a
  comment says users see before believing it. The banner is deliberately
  NOT dismissible — a dismissal flag would need the storage it is reporting as
  unavailable. **How many devices are actually affected is a number, not a
  guess**: the banner's probe feeds
  `lib/monitoring/report-storage-blocked.ts`, which sends one deduped Sentry
  warning tagged `site_data_blocked` / `storage_blocked` / `cookies_blocked` /
  `surface`. The dedupe ceiling is one per PAGE LOAD, not per session — a
  durable flag would need the blocked storage — and nothing in that module may
  read storage for the same reason.
- **Per-user offline data is admitted only through the session-owner readers.**
  Anything stored on the phone for a signed-in person (queue items, picker
  caches, the identity record, cached shells) is read only via
  `useSessionOwner` / `localSessionUser` (the cookie names the user) or the
  admitted readers built on them (`getAdmittedIdentity`, the owner-checked
  picker/queue reads); never trust a record because it is on the device. Every
  sign-out entry point calls `beforeSignOut` first (queue/meta/cache clear and
  the signed-out latch). Callers that swap accounts (`startImpersonation` /
  `stopImpersonation`) are on an explicit allowlist in
  `scripts/__tests__/sign-out-ratchet.test.ts`: a new account-swap path fails
  there until it is reviewed. Cold-open shells are gated by `ShellOwnerGate`
  (`scripts/__tests__/shell-gate-ratchet.test.ts`).

<a id="h12"></a>

- **No 100+ UUIDs in `.in()` / `.or()`** — Vercel silently truncates the URL
  and the query returns wrong results. Use an RPC, or
  `lib/supabase/chunked-in.ts` — prefer `selectAllInChunks` wherever the row
  count matters (`selectInChunks` drops a failed chunk's rows silently).
  SA-scoped reads (≤26 detachments) are safe; McDonald's alone is 223. An
  intersect does NOT narrow an admin's ids (their allow-list is null).
  **Enforced by `npm run lint:wide-scope`**; a genuine false positive opts
  out in place with `// wide-scope-ok: <why>`. → skill
  `eaglewatch-static-guards`.
<a id="h13"></a>

- **Every `'use server'` export needs a real authorization gate.** A server
  action is its own POST endpoint, callable by anyone with a session — a
  `requireAdminSection()` in `layout.tsx` gates the page render only. Use the
  gate the action's siblings use (`requireAdminSectionEdit`,
  `requireSupervisorOrAdmin`, `requireSaOrAdmin`, …) or read the snapshot
  (`canViewSection` / `canEditSection`). Not gates: `auth.getUser()`, `if
  (!access)`, and ⚠️ **`requireSectionEdit()` alone** (it passes every
  non-admin). **Pair both axes on every write under a classified admin
  section** — a role gate alone proves the *tier* (classification-blind, and
  `lint:authz` still reads it as clean); add `requireSectionEdit('<key>')`
  keyed by the **calling page's** section, not the table written. Denials
  throw; don't widen a `Promise<void>` action to carry them. **Enforced
  per-export by `npm run lint:authz`** (opt out in place: `// authz-ok:
  <why>`). → skills `eaglewatch-admin-rbac` (which gate, the pairings, the
  worked example) / `eaglewatch-static-guards` (what the guard can't see).
  **Route handlers (`app/**/route.ts`) are public endpoints too** and `lint:authz`
  checks every exported method: no layout guards a route, and the middleware's
  `/dashboard/admin` redirect is a convenience, not the boundary. A helper that
  RETURNS its denial (`assertCronAuth`, `requireAdminExportAccess`,
  `requireSectionView`, `verifyResendWebhook`, …) counts only when you act on it
  as the very next statement (`const denied = await H(); if (denied) return
  denied` / `if (!v.ok) return …`); throwing gates (`requireAdmin`,
  `requireSaOrAdmin`, …) and `withCronHealth` need only the call — but an ASYNC gate
  must be awaited or returned (`await requireAdmin()`, `return gate()`, an awaited
  `Promise.all(ids.map(…))`): a bare, `void`, `.then`/`.catch` or `forEach`-callback call
  discards the rejection and earns no credit, while a sync gate (`canViewSection`,
  `isAdminRole`) needs only the call. The same holds for a same-file helper that
  carries the gate (`async function assertCan() { await requireAdmin() }`): await or
  return it; a bare, `void`, `.then`/`.catch` or `forEach`-callback call earns no credit, a
  sync helper needs only the call (or to be the first argument of an inline
  `forEach`/`some`/`map`/…), and a helper that merely RETURNS an async gate or helper
  (`function check() { return requireAdmin() }`) is async however it is declared. A helper
  handed over by reference (async or sync) earns credit in these shapes only: an argument of the
  wrapper call that is the declaration itself when no inline function sits beside it
  (`export const save = withRateLimit(null, _save)`), the first argument of a mapper under an
  awaited `Promise.all`, and, for a sync helper, the first argument of an inline
  `forEach`/`some`/`every`/`map`/…; `setTimeout(check)`, `after(check)`,
  `const later = check`, a `forEach` thisArg or a `.then` rejection slot earn nothing. Only
  the FIRST argument of `forEach`/`some`/`map`/… counts as the callback. A wrapped handler
  must be ONE function (`withX(handler)`, curried or cast is fine); credit comes only from the
  wrapper-call chain from the initializer down to it. A conditional (`cond ? a : b`), `??` / `||` /
  `&&`, a comma, `[…][1]` or two handlers earns nothing, even when every branch gates (including
  `withCronHealth` inside it), so hoist the gate above it. A section gate
  (`requireAdminSection`, `canViewSection`) in front of a service-role read —
  in the file or one import away — also needs the role (`.isAdmin`,
  `requireAdmin`). Authorization is **not** CSRF protection: state-changing POSTs
  keep `rejectUnsafeRequest` (`lib/http/route-guard.ts`). A GET is not proof of
  read-only. Next derives HEAD from GET and answers OPTIONS itself, so HEAD is
  judged through GET and OPTIONS through its own export. A zero exit is static
  evidence, not runtime proof; the route's test is.
<a id="h14"></a>

- **A server `console.error` / `console.warn` takes a CONSTANT first argument** —
  `console.error('[ci-status] update failed', { ciId, code: error.code, error })`,
  never a `${…}` template, a `+` concatenation or a bare `console.error(err)`.
  Sentry Logs keeps only a 160-char window of the message and reads values from
  the object argument key by key (`PARAMETER_KEY_ALLOW_LIST` in
  `lib/monitoring/scrub-log.ts`: ids and enums only, never a free-text key), so a
  name or email interpolated into the message ships to Sentry and no scrubber can
  see it. A new id key goes in that list. Values go in the object, not as extra
  positional strings (`scrubLog` drops those: `console.error('[x] failed', b.id,
  err.message)` never reaches Sentry — write `{ batchId: b.id, error: err }`, and pass
  the Error itself, never `.message`). The value check is SHAPE only — a one-word
  name like `Maria` under `label` passes — so what you put under an enum key must
  be a code constant (`logSlug()` in `lib/monitoring/log-slug.ts` for a label).
  **Enforced by `npm run lint:log-args`** (opt out in place: `// log-args-ok: <why>`).
<a id="h15"></a>

- **Personal data never enters the repo** — no real name, mobile number, SSS /
  PhilHealth / TIN / Pag-IBIG number or personal e-mail in code, tests, seeds, docs
  or fixtures, and no spreadsheet / PDF / export tracked: keep sheets and reports
  outside git, invent test data (phones in the `0900…` range, ids like `12-3456789-0`,
  e-mails tagged `vokan.zirel+synthetic@…` — only a local part ending in `+synthetic` is excused).
  A value that is genuinely not personal opts out with `pii-ok: <why>` in a real
  comment on its line or the line above. **Enforced by `npm run lint:pii`** (git-listed files only).
  Staff-guide text and its capture scripts name only the invented guide world (Harborview Exchange …),
  never a real client site: **enforced by `npm run lint:guide-sites`** (opt-out `real-site-ok: <why>`).
<a id="h16"></a>

- **Staffing figures are per POOL, not per detachment.** On duty / needed today / relievers go through `getCoverageForDetachments` (live) or `readSnapshotAtom` (snapshots) — a sub-detachment returns `kind: 'pooled'` and never carries a verdict. The on-duty rule lives in `lib/staffing/on-duty.ts` and its SQL mirror in `compute_demand_snapshot`. A pool's member rows include the saved-count stand-in (`countLedgerForStore`; SQL `saved_count_standin_rows`, one copy per function, kept identical); `lib/demand/pool-fixtures.test.ts` + `supabase/tests/sub_detachments_parity.test.sql` must agree. → skill `eaglewatch-clients-detachments`.
<a id="h17"></a>

- **Never page a query (`fetchAllRows`, any `.range()` loop) whose `ORDER BY`
  isn't unique.** Ties resolve arbitrarily per page → pages overlap: some
  rows duplicate, others vanish, and the count still looks right.
  `fetchAllRows` appends a unique `tiebreak` (default `id`); a relation with
  no `id` must pass its PK, e.g. `{ tiebreak: ['kpi_key', 'day'] }`.
  Diagnostic: `rows.length` vs `new Set(rows.map(r => r.id)).size`.
<a id="h18"></a>

- **PostgREST caps every response at 1,000 rows server-side — `.limit(10000)`
  does NOT override it.** Rows past 1,000 vanish silently, and a
  `rows.length >= CAP` tripwire with CAP ≥ 1000 can never fire. Any read that
  can exceed 1,000 rows goes through `fetchAllRows`
  (`lib/dashboard/fetch-all-rows.ts`) or a server-side RPC. Truncated readers
  agree with each other (facet, badges, CSV, bulk-select all read the same
  short set), so cross-check a new cohort/facet count against SQL.
<a id="h19"></a>

- **supabase-js returns errors, it does not throw.** `try/catch` around a
  query catches nothing; a fire-and-forget write must read `.error`, or an
  outage is indistinguishable from a quiet day. The query builder is a
  thenable with **no `.catch()`** — `(supabase as any)` hides that from
  `tsc`, then it crashes at RSC render; wrap in `Promise.resolve()` first.
  Network failures also resolve, as `{ error, status: 0 }`. Server
  **actions** are the mirror image: they REJECT (a deploy invalidates the
  action ids baked into open tabs), so a timed poller must catch — use
  `startBackoffPoll` (`lib/ui/backoff-poll.ts`), never a hand-rolled
  `setInterval`.
<a id="h20"></a>

- **`.upsert()` needs a SELECT policy on top of INSERT** — PostgREST runs it
  as `INSERT … ON CONFLICT` and Postgres applies the SELECT policy to the
  conflicting row (`ignoreDuplicates: true` doesn't exempt it); an admin
  smoke test proves nothing. For idempotent insert-own writes prefer plain
  `.insert()` and tolerate `23505`. → skill `eaglewatch-db-changes`.
<a id="h21"></a>

- **`revalidatePath()` in a server action makes the action's own response
  carry a full re-render of the route the user is standing on** — root
  layout, every nested layout (sidebar + its `loadNavBadges` counts) and the
  page, *whichever* path was revalidated (probed on next 16.4.3, 20/20: the action
  POST has no `RSC` header, so the server ignores the client's router tree
  and renders from the root). An action that revalidates nothing re-renders
  nothing — so a stale sidebar badge after a write means that write never
  revalidated (or threw first), not that layouts are skipped. It is the #1
  cause of a "laggy button" on heavy admin pages (5–8s per click measured).
  Per-click writes on heavy pages take a `{ revalidate: false }` option and
  revalidate once, at the end, from a tiny dedicated action; never pair that
  action with `router.refresh()` (a second full render), and never put the
  write + refresh inside one `useTransition` (its `isPending` freezes every
  control — use per-row busy state).
  A caller that `await`s the action and then `router.push()`es still owes a
  revalidate if Back/Forward must show the change. Without one the push
  fetches the target fresh (action POST + one RSC GET), but Back replays the
  PRE-ACTION data with no request, 20/20 stale on `force-dynamic` and
  `cookies()` pages alike, exactly as for a push with no action at all. With
  `revalidatePath` (of either path) Back and Forward are fresh 20/20, at the
  cost of 2 renders (3 in some runs, when the push preempts the action).
  Probed on next 16.4.3; Next 15.5 refreshed automatically after such a push,
  but 16 queues that refresh only when the action revalidated something.
  When the same action also has callers that `router.refresh()`, give it an
  opt-in `{ revalidate: true }` that only the pushing caller passes, so a
  refreshing caller keeps one render (`deleteMovementReport` is the model)
  (enforced by `npm run lint:push-revalidate`; opt out in place with
  `// push-revalidate-ok: <reason>` above the push).
<a id="h22"></a>

- **A URL param the server does not read must be written SHALLOW.**
  `useUrlParams().writeParams` navigates by default; `{ shallow: true }` writes
  it through the History API instead, which Next syncs into `useSearchParams`
  with no navigation. On a `force-dynamic` page `router.push` only moves the
  address bar once the new RSC payload lands, so a purely client-side toggle's
  URL lags the UI it describes by a whole server round-trip — measured, `?view=`
  on UIR Statistics never arrived within 20s under CI load while the panel it
  encodes had rendered instantly. The mirror is worse: a shallow write of a
  param `page.tsx` DOES read moves the URL without re-rendering, so the page
  shows data that disagrees with its own address bar. **Enforced by
  `npm run lint:shallow-params`** (the mirror blocks; the other direction is
  advisory, because a shared component's route can only be guessed). One
  exception: while a navigating write from the same burst is in flight,
  `writeParams` upgrades a shallow write to a navigation of the full optimistic
  query (Next 16.4.3 still discards a pending navigation on
  `replaceState`/`pushState`, probed 20/20; see `shouldUpgradeShallow`).
  Same reasoning for a fire-and-forget `router.refresh()` after a write: paint from
  the action's own response and let the refresh reconcile, or the label sits on
  the old value for the length of a full re-render.
<a id="h23"></a>

- **A card that self-gates does NOT keep its data out of the browser.** Hiding a
  component removes it from the picture, not from the RSC payload or the server
  action's response — and role-restricted data is only restricted once the
  SERVER stops sending it. Statistics payloads are redacted at the
  server→client boundary by one shared projection
  (`lib/ci-stats/viewer-projection.ts`), applied in the page, all three reading
  actions and the export route, never per card; the projected payload carries a
  brand only that module can mint, so an unprojected value does not compile at a
  boundary. Don't `as CiStatsResult` a projected payload — that re-asserts the
  redacted fields and is how the rule was lost once already. **Enforced by
  `npm run lint:viewer-projection`** on top of `npm run typecheck`.
  **Every payload crossing the boundary goes through it, including the ones with
  nothing to redact** — `ci_stats_now` gets an identity projection
  (`projectCiStatsNowForViewer`) purely for the brand. Exempting a payload
  because "there is nothing sensitive in it" is a claim about today's contents
  that nothing re-checks, and it takes that boundary out of the guard's count,
  so the next reader of it is not red on the day it lands.
<a id="h24"></a>

- **Never call `toLocaleString` / `toLocaleDateString` / `toLocaleTimeString`
  on a timestamp without `timeZone: 'Asia/Manila'`.** In a client component
  the SSR pass formats in UTC and the browser in PHT → hydration error #418;
  in a Server Component / PDF it ships an 8h-off value. Allowed:
  number/currency `toLocaleString`, date-only renders anchored to noon
  (`new Date(d + 'T12:00:00Z')`), a deliberate `timeZone: 'UTC'` pin on a
  fake-UTC wall-clock value, and a `// tz-ok: <why>` comment. **Enforced by
  `npm run lint:tz`.** A time zone satisfies `lint:tz` only; a date + time goes through `formatPhtDateTime`, enforced by `npm run lint:datetime-join`. See invariant #5.
<a id="h25"></a>

- **Never READ the clock at render time in a `'use client'` file** — a
  useState/useMemo/useRef/useReducer initializer calling `Date.now()`,
  zero-arg `new Date()`, `todayPHT()` or zero-arg `phtNowLocal()` (direct or
  inside a lazy `() => …`), a clock-seeded local passed to one of those
  hooks, or a parameter default / `?? Date.now()` body fallback that does the
  same in a module the client file imports (directly or transitively). Same #418 risk
  as the toLocale* rule above, plus a real correctness bug even where the
  component never SSRs at all: the four guard-request forms seeded
  `date_submitted` from `todayPHT()` in a `useState` initializer, so a
  guard's skewed phone clock wrote the wrong date on a real record. Thread a
  server-computed value down as a prop (`lib/datetime/today-context.tsx`'s
  `useToday()`, or a page-specific `nowMs`/`today` prop) instead. **Enforced
  by `npm run lint:clock-render`** (no baseline; opt out in place with
  `// clock-render-ok: <reason>`). See invariant #5.
<a id="h26"></a>

- **No bare `detachments(name)` embed** when the parent has multiple FKs to
  detachments (notably `employees`: `detachment_id` + `home_detachment_id`).
  Use `detachments!detachment_id(name)` + `.maybeSingle()` — PostgREST
  throws PGRST201 otherwise. → skill `eaglewatch-clients-detachments`.
<a id="h27"></a>

- **Every new table and sequence is born CLOSED** — the default ACL that used
  to grant `anon` / `authenticated` on every new `public` table was revoked
  on 2026-09-07 (Supabase applies the same default to every project on
  2026-10-30), so an ungranted table is invisible to PostgREST (every read
  42501). Every `CREATE TABLE` migration carries explicit GRANTs to
  `authenticated` / `anon` (if it needs read) / `service_role`; `serial`
  needs its sequence granted too, `IDENTITY` does not (prefer `IDENTITY`). A
  table that *should* be unreachable says so in place with
  `-- table-grant-ok: <table> — <why>`. **Enforced by
  `npm run lint:table-grants`.** → skill `eaglewatch-db-changes` (the SQL, the
  measured failure modes).
<a id="h28"></a>

- **Every new function is born CLOSED too** — the `functions_born_closed` event
  trigger (20260923140000) strips PUBLIC `EXECUTE` from every routine created in,
  or moved into, `public`, the moment the CREATE ends and BEFORE the migration's
  own GRANTs run. So anything a signed-in session evaluates — an RPC, an RLS
  policy's helper, a function an invoker view calls, a nested invoker helper —
  needs `GRANT EXECUTE … TO authenticated` in its migration, or it fails with
  `permission denied for function` (loud, never silently open). `CREATE OR
  REPLACE` keeps existing grants; the trigger never touches a role grant. Keep
  writing `REVOKE … FROM PUBLIC` anyway — `lint:definer-grants` still requires it
  and it protects any database without the trigger. **Enforced by** the trigger
  plus the `function-*` / `born-closed-*` arms of `npm run verify:relation-grants`
  (after the CI replay, and weekly on prod). → skill `eaglewatch-db-changes`.
<a id="h29"></a>

- **The mirror-image rule: a relation that admits nobody must not be GRANTed.**
  A table whose RLS admits no `anon` / `authenticated` rows, or a sequence
  (RLS cannot gate one at all), must carry no session-role grant. `lint:table-grants`
  polices the missing half; this is the residue half, and it is the reason eight
  objects survived two migration-text sweeps — a text scan can only find objects
  the repo already has an opinion about, and this class was granted by the old
  default ACL, which no migration mentions. **Enforced by
  `npm run verify:relation-grants`**, a CATALOG query rather than a grep, run as a
  step of `migration-replay.yml` after the whole history has replayed — and, since
  2026-09-22, against **live production** every Monday by the `Relation grant
  drift` job in `definer-drift.yml` (`npm run audit:relation-drift`, needs the
  `SUPABASE_DB_URL` secret: the weekly checks use a login that can only read the
  catalog, so a check that calls a new function needs a migration granting it to
  `catalog_checker` and its name in `scripts/lib/catalog-checker-invariant.mjs`;
  that login holding anything more is itself a finding, `npm run
  verify:catalog-checker`, run in the same two places). The two answer different
  questions and you need both:
  a from-zero replay can only ever confirm what the migrations say, so a grant
  added by hand in the SQL editor — or one a migration silently failed to remove —
  is invisible to it. That is not hypothetical: it is how two views carried
  `authenticated` INSERT/UPDATE/DELETE on prod from May to September 2026, closed by PR 1176.
  The prod arm runs with `--no-self-test` (the self-test plants violations with
  DDL, which must never touch a live database); what proves it is not blind there
  is the unconditional census floor. It reads
  policy **roles**, not policy count: a table whose only policy names `anon`, or
  whose only policy is RESTRICTIVE, still admits nothing. A load-bearing grant is
  declared in `EXCEPTIONS` (`scripts/lib/relation-grant-invariant.mjs`) with the
  call site that needs it — the entry is then **asserted** in both directions, so
  it cannot rot into a silent suppression. There is one today. → skill
  `eaglewatch-static-guards`.
<a id="h30"></a>

- **…and on top of it, the anon zero ratchet: `anon` must hold NOTHING in
  `public`.** That rule is *conditional* — it asks whether a policy admits the
  role — and a PERMISSIVE policy written with no `TO` clause (i.e. TO PUBLIC)
  satisfies it by construction, which is how eight tables escaped two sweeps. So
  the same guard also enforces an unconditional one: **no privilege for `anon` on
  any relation of any relkind** — table, view, matview, sequence, foreign table,
  table ACL, column ACL, or a grant to PUBLIC. Production and a from-zero replay
  both measure zero. `authenticated` is deliberately NOT in it (it legitimately
  holds ~220 relations); the escape hatch is the same asserted-both-ways
  `EXCEPTIONS` list, and there is no anon entry. Do **not** "improve" this by
  reading policy predicates — `USING (is_published)` admits anon while naming no
  auth function, so that heuristic false-reds in both directions and was rejected
  in #1100.
<a id="h31"></a>

- **…and a third arm, the view read-only ratchet: on a view or matview, a
  session role may hold SELECT and NOTHING ELSE.** The two rules above leave one
  shape unjudged and it is the shape #1176 actually was — the conditional arms
  filter `relkind in ('r','p','S')` so they never look at a view, and the zero
  ratchet looks at every relkind but only for `anon`, so an `authenticated`
  WRITE grant on a view fell between them. On the morning the live-prod arm was
  switched on it read production and reported **zero findings over 27 views**
  carrying `authenticated=arwdDxtm`; 20260922120000 revoked the write half on all
  27 (SELECT kept, `service_role` untouched) and a from-zero replay reported the
  identical 27, so this was default-ACL residue reproducible from the history,
  not a hand edit. Unlike the zero ratchet this one is safe to state flatly for
  `authenticated`, because it judges the **verb and never the count**: SELECT is
  untouched everywhere, so the ~220 legitimate grants cannot red and nothing has
  to be kept in step. It is spelled as an ALLOWLIST (`VIEW_ALLOWED_PRIVILEGES`),
  not as the four write verbs — MAINTAIN did not exist before PG17 and all 27
  holders carried it, so a denylist would already have been out of date. And
  updatability is **reported, not filtered on**: only 1 of the 27
  (`detachment_areas`) is auto-updatable, but an inert grant goes live the day a
  view gains an INSTEAD OF trigger, with no ACL change to notice.
<a id="h32"></a>

- **…and a fourth, the table verb ratchet: on a table a session role may hold
  SELECT / INSERT / UPDATE / DELETE and NOTHING ELSE.** The conditional arms ask
  *whether* a policy admits the role, never *which verbs* it holds, so on
  2026-09-23 189 tables carried `authenticated` TRUNCATE / REFERENCES / TRIGGER /
  MAINTAIN (pre-2026-09-07 default-ACL residue — every table created since holds
  the four DML verbs exactly) behind policies that correctly admit it. TRUNCATE is
  the one table verb RLS does not gate, so **a policy never excuses it**.
  20260923120000 took all four off (derived from the allowlist, and it asserts the
  DML half survived pair for pair). Same shape as the view arm — the **verb, never
  the count**, an ALLOWLIST (`TABLE_ALLOWED_PRIVILEGES`) — and the reason a saved
  per-relation snapshot of `authenticated`'s grants was rejected: it would have
  recorded all 189 residue sets as "expected". A new table's migration grants
  `SELECT, INSERT, UPDATE, DELETE` to `authenticated`; **never `GRANT ALL`**.
<a id="h33"></a>

- **`CREATE OR REPLACE FUNCTION` REPLACES the whole `proconfig` array — it
  does not merge.** Restating a body without repeating every `SET` silently
  drops the ones you left out, with no error. That is how a
  `plan_cache_mode = 'force_custom_plan'` pin evaporates — and it takes
  `search_path` with it. It matters because Postgres builds a **generic plan on
  the sixth execution** of a cached statement and PostgREST pools connections:
  measured on prod, `uir_stats` 1,567 ms → **16,094 ms** on call six. No error,
  no wrong answer, ~15x slower in production only. Put the pin in the
  **definition**, not only in an `alter function`, and carry every existing
  `SET` forward. **Enforced by `npm run lint:plan-cache`.** ⚠️ A benchmark taken
  through the Supabase MCP **cannot see this** — it opens a new session per
  statement, so it only ever measures a custom plan. → skill
  `eaglewatch-db-changes` (how to force both arms).
<a id="h34"></a>

- **No native `confirm()` — use `components/ConfirmActionDialog`** (the guard blocks
  every spelling: `window['confirm']`, a `const w = window` alias, `document.defaultView`;
  **enforced by `npm run lint:native-confirm`**). The dialog lazy-loads behind an
  `aria-busy` "Loading…" shell, so a test must find it with `dialog()` / `dialogBtn()`
  from `__tests__/helpers/confirm-dialog.tsx`, never a bare `getByRole`. Tests
  `await act(async () => …)`, never a bare sync `act(…)` (it can drop a state update;
  **enforced by `npm run lint:bare-act`**, opt out with `// bare-act-ok: <reason>`). A caught
  exception's text never reaches the screen (Rule S, `npm run lint:raw-error-text`):
  fixed "<Verb> failed — check your connection and try again." +
  `addBreadcrumbLazy('action.rejected', '<area>:<action>')` + one recovery refresh.
  **A signed-out call REJECTS** (the middleware answers a session-less server-action POST with a 401): bind the error (`catch (e)` / `.catch((e) => …)`),
  show `actionFailureText(e, <fixed text>)` so that rejection reads as the signed-out note, and re-read the page only when `!isSignedOutRejection(e)`
  (a session-less refresh redirects to /login and loses the form). **Enforced by `npm run lint:signed-out-catch`**; opt out in place with
  `// signed-out-ok: <reason>`.
  A blocked account's call rejects the same way (403 / 503 with a fixed body, `lib/auth/account-gate.ts`): `actionFailureText` shows that text and the offline queue keeps the report queued.
  The lint also flags a string-literal const, or an inline sentence literal (a string with a space; `setStage('failed')` stays free), handed to a `setX(…)` in a catch (A3: put it in
  `actionFailureText(e, TEXT)`; a catch that wraps only client-side work, such as an image compress, a file parse or a canvas, takes `// signed-out-ok: <reason>`) and a re-read AFTER the
  try that runs on a flag the catch set (B2: record `isSignedOutRejection(e)` in the catch and skip the re-read). It does not see a flag held in a ref / counter / result object, a text passed to
  `toast.error(…)`, a text built by a template with substitutions, or a handler passed by reference: check those shapes by hand (limits: header of `scripts/lib/signed-out-catch-matchers.mjs`).
  **New code makes that refresh through `useSafeRefresh()` (`lib/ui/safe-refresh.ts`),
  never a bare `router.refresh()`**: Next 16.4.3 treats a refresh whose own request
  fails as non-recoverable and hard-reloads the page (the service worker then serves
  `/offline` and the user's unsaved edits are lost). The helper probes
  `/api/public/ping` first and, when the server is unreachable, skips the refresh
  and shows a connection-lost toast with Retry and a close button (`{ silent: true }` for
  background refreshes, `{ message }` for a caller's own fixed wording). Overlapping calls share one probe
  and one refresh; a result after unmount is dropped, and so is a failure that lands after any other hook instance saw the
  server answer (module-level marker; the toast id is shared by every instance on the page). **After the action RETURNS any
  result (ok or a returned error; not on a rejection) call `noteServerReached()`** from the same file: it dismisses the
  connection-lost toast the user may have followed ("Save again"), drops the armed `online` retry and returns whether a recovery
  refresh was owed. Dropping it is only safe when the returned result itself revalidates the page (an `ok` write: every
  `ok` return of the action must `revalidatePath`, even a "nothing to write" one); after a returned error (or an `ok` that
  revalidates nothing) run the hook's `refresh()` when `noteServerReached()` returned true. While the browser reports offline no toast is shown
  (the offline bar in the dashboard layout owns that) but the refresh still re-runs on the `online` event.
  A caller that must not refresh while something is open (a dialog with typed fields) passes `{ skipIf: () => open, onRefreshed }`: the guard is read live when the probe settles on every path (first probe, Retry, `online` retry), a skipped call resolves `'skipped'` and the refresh stays owed to the caller, who clears its own flag in `onRefreshed` and calls `refresh()` again when the guard lifts (never `noteServerReached()` for that: it clears other instances' state).
  **Enforced by `npm run lint:safe-refresh`** (`scripts/check-safe-refresh.mjs`, TypeScript AST, same per-file count ratchet as
  `lint:raw-error-text`): no NEW bare `router.refresh()` — a zero-arg `.refresh()` on a `useRouter()` result (aliases,
  `const { refresh } = useRouter()`, `useRef(router).current`) or on any receiver NAMED `router` (props, parameters), or
  `router.refresh` passed as a value. The older sites are baselined in `scripts/safe-refresh-baseline.json` and shrink one area PR at a
  time (each PR lowers the baseline for the files it converts with `node scripts/check-safe-refresh.mjs --write-baseline`, which refuses to grow; a STALE baseline, a lower count or an entry with no sites left because another PR already fixed them on a newer main, is only a printed warning with exit 0, while growth, a higher count or a file missing from the baseline, stays red; `lint:raw-error-text` keeps failing on a stale baseline). Opt out in place
  with `// bare-refresh-ok: <reason>` (a real comment on a line the call spans or alone on the line above; the helper's own call is the one
  such site). Planted fixtures in `scripts/fixtures/safe-refresh/` run on every invocation.
  **Conversion recipe** (the area PRs; each converted file's baseline entry is lowered in the same PR):
  - catch site: `router.refresh()` → `void safeRefresh()`, or `await safeRefresh(…)` inside an open `startTransition` that locks the form
    (`const safeRefresh = useSafeRefresh()` once per component);
  - repaint-flag site: `if (repaint) router.refresh()` → `if (repaint) void safeRefresh()`;
  - a form with unsaved edits on screen passes `{ message: UNSAVED_EDITS_TOAST_TEXT }`; a background / effect / focus refresh passes
    `{ silent: true }`; a Reload / Retry button is a plain `safeRefresh()`;
  - after an action RETURNS a result call `noteServerReached()`; when it returns true and the result did not revalidate, run `safeRefresh()`;
  - a test that mocks `next/navigation`'s `useRouter` and asserts `refresh` keeps its mock and awaits it (the refresh lands after the probe):
    `__tests__/helpers/safe-refresh.ts` has `stubPing({ reachable })` (stubs only `fetch('/api/public/ping')`, other fetches pass through),
    `settleProbes()` (lets a probe in flight finish) and `resetSafeRefresh()` for `afterEach` (after `cleanup()`); a sonner
    mock needs a `dismiss` (the shared `sonner-mock.ts` has one). **In an existing test keep the assertions inline**
    (`await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))`; `await settleProbes(); expect(refresh).not.toHaveBeenCalled()`): the
    test-integrity guard counts the `expect`s written in the test file, so moving one into `expectRefreshed` / `expectNotRefreshed` reads as a
    dropped assertion and forces an owner merge. Those two wrappers are for new test files only.
  **An owed refresh survives unmount** (issue 1967): an instance that unmounts while it owes a refresh (toast shown, `online` retry armed, refresh in
  flight; most failed saves are in dialogs that close) still dismisses its toast and removes its listeners, but leaves a module-level flag.
  `components/offline/SafeRefreshSettler.tsx`, mounted ONCE in `app/dashboard/layout.tsx`, settles it with one silent refresh (at once, then on
  `online`, when the tab becomes visible, and on a 5 s, 15 s, then every-60 s backoff while it is visible and online, until it succeeds); with no settler mounted the next `useSafeRefresh` instance to mount settles
  it; `noteServerReached()` also returns true for it (and clears it). A Settings save that comes back ok while a refresh was owed shows
  `SAVED_THEN_RELOADED_TEXT` (`app/dashboard/settings/saveNotes.ts`), never a plain "Saved." (issue 1966).
  **Outside `/dashboard`** there is no Toaster and no offline bar (and no recovery caller today): the helper still never hard-reloads there
  (unreachable = nothing happens), but a future non-silent caller there must mount a Toaster itself.

<a id="h35"></a>

- **E2e specs import `test` / `expect` from `e2e/fixtures/test.ts`, never from `@playwright/test`.** The fixture adds the
  dup-window probe: it instruments every browser context of a test (also `browser.newContext()` ones) and records when an id
  inside a parked streamed segment (`<div hidden id="S:N">`) also exists outside it — the "element resolved to 2 elements"
  flake (PR 1387). **A dup window FAILS the attempt** (`dupProbeFail` defaults to true since the root cause was fixed, see h37 / `#1452`);
  a spec that must keep it off writes `test.use({ dupProbeFail: false })` with a reason in a comment.
  `e2e/streaming-reveal.spec.ts` (deferred `$RV`, ~3 s window) is the regression guard and runs in the normal suite.
  Stuck segments, hydration errors and end-state duplicates stay report-only. `e2e/reporters/dup-summary.ts` writes the job-summary line
  (every attempt counted, retries included) and fails the run for any test without the `dup-probe` annotation (the
  fixture, not the reporter, fails an attempt for a dup window). **Enforced by `npm run lint:e2e-fixture`** (type-only imports and the plain `playwright` library package pass).

<a id="h36"></a>

- **A key listener on `window` in the capture phase must stand down under the account-mismatch cover.** The cover
  (`components/auth/SessionExpiryGuard.tsx`) silences keys with a window-capture `stopImmediatePropagation`, which cannot silence a
  window-capture listener registered BEFORE it: an Escape-to-close handler of a dialog would close the previous user's dialog and drop
  what was typed in it. Such a handler returns early on `isPageCovered()` (`lib/auth/page-cover.ts`, imported from
  `@/lib/auth/page-cover`). Listeners on `document` or below need nothing (the cover's window listener runs first)
  (enforced by `npm run lint:page-cover-keys`; opt out in place with `// page-cover-ok: <reason>` above the call).
<a id="h37"></a>

- **A provider mounted in a dashboard layout above page loading boundaries must publish a stable context value** (a keyed registry,
  `lib/ui/keyed-registry.ts`, or `lib/ui/value-store.ts` read via `useSyncExternalStore`), never state that changes after mount. A
  changed value client-renders the page's still-streaming Suspense boundary next to its hidden server copy (`<div hidden id="S:N">`)
  and duplicates it ("element resolved to 2 elements", `#1452`: NavGroupMemory, PortalBadgeProvider and UnreadNotificationsProvider did
  this). The proof pattern is the stableContext spy test: render the provider, drive its state, and assert the context value a consumer
  receives keeps the same identity (`components/nav/__tests__/PortalBadgeProvider.stableContext.test.tsx`, which also covers UnreadNotificationsProvider, and `NavGroupMemory.stableContext.test.tsx`).
  Consumers re-render through the store, not through context. `e2e/streaming-reveal.spec.ts` catches a regression end to end.

Relocation note: numbered invariant references resolve in [Architecture invariants](architecture.md#architecture-invariants--get-these-wrong-and-things-break).
