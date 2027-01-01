## Where things live

| Concern | Location |
|---|---|
| IDOF / authorized headcount helpers | `app/dashboard/admin/master-lists/stores/duty-utils.ts` |
| DMC cell write actions (confirm, edit, delete) | `lib/dtr-actions.ts` |
| Scope + period-lock helpers (shared) | `lib/dtr-scope.ts` |
| Reason code constants (client-safe — no server-only deps) | `lib/dtr-reason.ts` |
| Tamper-risk computation | `lib/tamper-risk.ts` |
| Image compression (mobile photo uploads) | `lib/compress-image.ts` |
| Stable shell-provider store (`useSyncExternalStore`, no changing context value; #1452) | `lib/ui/value-store.ts` (and `lib/ui/keyed-registry.ts`) |
| Guard sound-off pairing algorithm | `lib/soundoff/pair.ts` |
| Guard movement form payload builders | `lib/movements/` |
| SA payroll grid builder | `lib/sa-payroll/grid-builder.ts` |
| Auth + scope (`requireSupervisorOrAdmin`, `requireSaOrAdmin`) | `lib/auth.ts` |
| Audit-log writer (`logAuditEvent`) — call from every cross-cutting write | `lib/audit-log.ts` |
| PHT datetime helpers (`todayPHT`, etc.) | `lib/datetime/pht.ts` |
| Server-computed "today" for client components (`useToday()`) | `lib/datetime/today-context.tsx` |
| One clock instant per server render (`getRequestNow()`, `getRequestTodayPHT()`) | `lib/datetime/request-now.ts` |
| Date + time in one string (`formatPhtDateTime`, presets) | `lib/datetime/pht-datetime.ts` |
| On-screen date + time element (`<PhtDateTime>`) | `components/datetime/PhtDateTime.tsx` |
| On-screen date-only / time-only elements (`<PhtDate>`, `<PhtTime>`) | `components/datetime/PhtDate.tsx`, `components/datetime/PhtTime.tsx` |
| Real-device date+time check page (admin) | `app/dashboard/admin/health/datetime/` |
| The DMC cell card (DMC pivot AND Sound-off page) | `components/reports/dmc/SoundoffCellCard.tsx` |
| Guard Requests state machine | `lib/guard-requests/status-transitions.ts` |
| Decision-support projection math (pure) | `lib/guard-requests/decision-support-pure.ts` |
| Notification routing matrix | `lib/guard-requests/notifications.ts` |
| Cron materialization (route + live RPC defs) | `app/api/cron/guard-requests-materialize/route.ts` + `supabase/migrations/20260818170000_materialize_cron_to_node.sql` |
| Migrations | `supabase/migrations/` (timestamped + numbered) |
| DAR coverage + roster + compliance + status derivation | `lib/dar/` |
| Was a (possibly auto-closed) store served on a date / in a period? Past-date DAR, DMC, DTR, sound-off and recon views read this, not `status` | SQL `detachment_served_on` / `detachment_status_on` (`20261121100000_historical_served_stores.sql`) + TS twin `lib/detachments/served-on.ts` (`isServedOn`, `isServedInPeriod`, `servedOrFilter`, `loadClosedPeriods`) |
| Payroll period rules | `lib/payroll/periods.ts` |
| Biometric ingestion → events → violations → IAS draft | `lib/biometrics/` |
| IAS record types, blotter sequencing, PDF render | `lib/ias/` |
| Admin RBAC v2 | `lib/admin-rbac/` |
| Supervisor + admin notification stop-gap helpers | `lib/notifications/` |
| "Email accepted, in-app not written" retry (cursor + emailed marker, in-app-only resend) | `lib/notifications/emailed-notice.ts` |
| Manpower Deviation — pure helpers | `lib/deviation/` (singular) |
| Manpower Deviation — actions / glue / cache | `lib/deviations/` (plural) |
| Pools (main + sub-detachments), pooled staffing figures | `lib/detachments/pools.ts`, `lib/demand/pool-inputs.ts`, `lib/demand/relievers.ts` (§4), `lib/staffing/on-duty.ts`, `lib/demand/snapshot-read.ts` |
| Allowance pool scope — a main's supervisors judged on the pool; ONE path for every allowance surface | `lib/allowance/pool-scope.ts` (pure), `lib/allowance/pool-scope-loader.ts` (server) |
| A node script importing app code (`@/lib/…`) instead of hand-copying it | `scripts/alias-hook.mjs` → skill `eaglewatch-static-guards` |
| Managed dropdown (filter / add / rename / merge / delete, Undo) — city, religion, offense, uniform, NCT label, store type | `components/ManagedCombobox.tsx` + `components/managed-combobox/` + `lib/option-lists/` → skill `eaglewatch-employees-profiles` |
| Client ID (`clients.client_number`) + Client Groups — parsing, DB error mapping, import core/reader, Companies view helpers | `lib/clients/` (`client-identity.ts`, `client-id-import.ts`, `client-id-import-read.ts`, `companies-view.ts`) |
| Cmd-K company/site search incl. by Client ID | companies: `lib/client-search.ts`; sites (incl. Client ID number match): `lib/detachment-search.ts` |
| Promotion orders: pages, saved orders, their rules and the printed sheet | pages `app/dashboard/admin/materials/promotion-order/`; library `lib/promotion-order/` (addresses `paths.ts`, reads `records.ts`, view rule `access.ts`); screen pieces `components/promotion-order/` |
| HTML brainstorms, design reviews, ship reports, mockups | not in this tree: the private archive or `~/claude-notes` (`docs/` is an allowlist enforced by `npm run lint:pii`) |
| Timesheet (McDonald's DTR page): settings, half months, types | `lib/timesheet/` (`config.ts`, `half-month.ts`, `types.ts`) |
| Timesheet rules, all pure: one day, one store's half month, store list, filters | `lib/timesheet/` (`day-state.ts`, `store-state.ts`, `list.ts`, `filters.ts`) |
| Timesheet server reads, the browser allowlist, intent to database rows | `lib/timesheet/` (`load.ts`, `view.ts`, `build-write.ts`) |
| Timesheet Copy: the sheet text (server), the clipboard write (client) | `lib/timesheet/` (`copy.ts`, `clipboard.ts`) |
| Timesheet actions, export and print | `app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/` (`actions.ts` reads, `write-actions.ts`, `report.ts`) |
| Timesheet screens | `components/reports/timesheet/` (`TimesheetPage` > `StoreList` > grid or phone list, `DayPanel`, `ToSettle`, `CopyBox`) |
| Timesheet database: tables, reads, writes | `supabase/migrations/20270402100050_timesheet_tables.sql`, `20270402100100_timesheet_reads.sql`, `20270402100200_timesheet_writes.sql` |
- Supervisors' morning summary and the DAR getting-started notice (builder, loader, runner): `lib/supervisor-summary/`; a cron notice the summary carries passes `inboxVia: 'daily-summary'` to `notifySupervisors`.
