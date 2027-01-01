import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { glob } from 'glob'

/**
 * Static-analysis ratchet: every NEW server-action file must call gate() or
 * withRateLimit(). The ALLOWLIST below is what is deliberately exempt.
 *
 * HISTORY / WHAT THE ALLOWLIST MEANS NOW. It began as a bulk grandfathering of
 * the un-gated action files that existed when rate-limiting shipped, every entry
 * justified as "whittle down in follow-up PRs". Nobody ever did, and it grew to
 * 151 entries — the exemption list was quietly becoming the default. It has now
 * been audited once, in full, and 13 entries were removed by actually gating
 * them (see below). What remains is exempt on the merits, not by inheritance:
 * read-only readers/exports, writes that funnel through an already-gated core
 * (submitMovement, transitionStatus, lib/dtr-actions.ts), routes covered by the
 * per-IP layer in middleware.ts, and genuinely low-volume admin one-offs.
 *
 * So a new entry is no longer "grandfathered" — it is a claim that one of those
 * categories applies. Say WHICH in the comment.
 *
 * COVERAGE: every remaining entry has now been read and checked once — not just
 * the ones that changed. The audit asked four questions of each file: does it
 * actually write; is it invoked per-row / on a poll / in a client-driven loop;
 * does it have a real authorization gate; and is the justification written here
 * factually true. Several comments turned out to be wrong and are corrected in
 * place (the "local gate() helper" claim on post-inspections, "admin-gated
 * (getAdminAccess)" on the notification preview, "no state mutation" on the
 * decision-support block, and two false claims of parity with a peer). Where the
 * audit found a real hole it was fixed in the same PR rather than annotated.
 *
 * THE CRITERION THAT DROVE THE AUDIT, for whoever revisits this: the sharpest
 * signal for "high-frequency write path" turned out to be
 * lib/offline/register-handlers.ts. Every action registered there is a form
 * filed from a phone in the field AND replayed in a burst when the device
 * reconnects — which is precisely the shape a per-user cap exists for. Eleven
 * allowlisted files were registered offline replay handlers; all eleven are now
 * gated. If you add a new offline handler, gate it in the same PR.
 *
 * The two remaining removals were writes that bypassed a gate their own siblings
 * had: createAOLikeMovement (a second write path into guard_movement_reports
 * that skips submitMovement's movement_submit gate) and uploadDARPhoto (called
 * once per file per DAR cell).
 *
 * To shrink the allowlist:
 *   1. Add a gate() or withRateLimit() call to the action
 *   2. Remove the file from ALLOWLIST below
 *
 * To add intentional exception (action that genuinely shouldn't be rate-limited):
 *   1. Add the file path to ALLOWLIST with a // comment explaining why
 *
 * To check what is missing locally, grep for action files that do NOT
 * contain a call to gate or withRateLimit.
 *
 * THE BLIND SPOT THAT USED TO BE HERE — CLOSED 2026-09-11. Until then the scan
 * globbed actions.ts / *-actions.ts / *-action.ts only, which is a FILENAME
 * convention rather than a property of the module, so a 'use server' module
 * named anything else was invisible to it and could ship un-gated and unlisted
 * with a green run.
 *
 * It cost something. lib/dar/save-entry.ts — the DAR draft autosave, fired on a
 * 3s debounce per card — sat in it, and on 2026-09-04 a client holding an
 * unsatisfiable optimistic lock drove it for six days: 98.5% of every
 * transaction on the database a rollback and the PostgREST pool held by eleven
 * backends. Nothing in this file would have said it was missing.
 *
 * (For the record, a per-user cap would NOT have stopped that incident: the
 * ~100 calls/second were PostgREST re-issuing the statement internally after
 * the gateway timed out, with no client attached — the action itself made about
 * fifteen requests. The fix for the incident was making the conflict return
 * instead of raising 40001. The blind spot is a real hole on its own merits,
 * which is why it is closed here, but it is not the thing that pinned the CPU.)
 *
 * Measured when the glob widened: 288 'use server' modules exist, the old globs
 * saw 224, so 64 were invisible and 59 of those called neither gate() nor
 * withRateLimit(). TEN of the 59 were write-capable — not the three previously
 * recorded here, a count that came from a file-local regex and so could not see
 * lib/queue-views/page-defaults.ts writing transitively through
 * getOrCreatePrefs(). All ten are gated now; the other 49 are read-only and are
 * listed in the dated block at the end of ALLOWLIST, each read individually.
 *
 * TWO THINGS TO KEEP IN MIND IF YOU TOUCH THE SCAN:
 *
 *  1. It must test the DIRECTIVE, not a substring. 57 files in app/ + lib/ +
 *     components/ mention 'use server' only inside a comment; a naive
 *     `content.includes(...)` reports every one of them as an un-gated action.
 *     See hasUseServerDirective below.
 *  2. "Write-capable" cannot be decided from one file's text. page-defaults.ts
 *     is the worked example: no write of its own, a write one call away.
 */
const ALLOWLIST: ReadonlySet<string> = new Set([
  // Auth flows — early-onboarding, gated by middleware + role checks instead
  'app/(auth)/accessibility/new/actions.ts',
  'app/(auth)/profile-setup/actions.ts',
  'app/(auth)/signout-action.ts', // auth signout, no meaningful abuse surface
  // Retired guard self-filing (Beyond 12): refuses every caller and writes nothing, so there is nothing to abuse. The supervisor
  // actions that replaced it (lib/beyond-12/actions.ts) are gated with field_report_submit.
  'app/dashboard/reports/beyond-12-hours/actions.ts',

  // (geocode-actions.ts used to sit here as "low-frequency maintenance". It
  // isn't: it drives the PAID Google geocoding API from an uncapped loop behind
  // a re-clickable button. Now gated with geocode_pool / geocode_single, the
  // limits its sibling Fit-engine geocoder already used.)
  // Admin-gated map data (lazy all-rows pin fetch + on-click drawer props), read-only
  'app/dashboard/admin/clients/detachments/map/map-actions.ts',
  // Admin-gated (requireAdmin + requireSectionEdit('clients')) manual coverage-health
  // snapshot refresh — same low-frequency batch the hourly cron runs; grandfathered
  // like the peer map admin actions above.
  'app/dashboard/admin/clients/detachments/map/coverage-health-action.ts',
  // Admin-gated workforce-lens readers (requireAdmin + canViewSection('deployment'||
  // 'discipline')): server-aggregated bucket counts + per-site roster/movement reads,
  // read-only. Same treatment as the peer map-actions reader above.
  'app/dashboard/admin/clients/detachments/map/workforce-actions.ts',
  // Admin-gated heat-metric reader (requireAdmin + per-metric canViewSection):
  // read-only per-detachment aggregate counts for the ops-map heatmap (density via
  // workforce_lens_live_counts; movements/discipline/requests via the map_heat_activity
  // SECURITY DEFINER RPC). No paid external call. Same read-only treatment as the
  // workforce-actions reader above. (heat-export.ts is a *-export.ts file, outside the
  // scan's actions.ts glob — like the peer workforce-export.ts — so it's not listed here.)
  'app/dashboard/admin/clients/detachments/map/heat-actions.ts',
  // read-only, requireAdmin-gated map reader (trouble lens)
  'app/dashboard/admin/clients/detachments/map/trouble-actions.ts',
  // Admin-gated crew-experience-lens reader (requireAdmin + canViewSection('deployment'||
  // 'human-resources')): server-aggregated per-detachment crew-average experience band
  // for the ops-map experience lens (one get_guard_experience_facts read, active-crew
  // filtered). Read-only; same treatment as the peer workforce/trouble-actions readers above.
  'app/dashboard/admin/clients/detachments/map/experience-actions.ts',
  // Admin-gated travel-grade-lens reader (requireAdmin + canViewSection('deployment')):
  // server-aggregated per-detachment median-commute band for the ops-map travel lens
  // (one loadTravelRows read, profiles join skipped). Read-only; same treatment as the
  // peer workforce/trouble/experience-actions readers above.
  'app/dashboard/admin/clients/detachments/map/travel-grade-actions.ts',
  // Near-duplicate site-name lookup for the Add/Edit Detachment form (#831):
  // READ-ONLY and advisory — requireAdmin()-gated, runs from a page already
  // behind requireAdminSection('clients'), and returns at most 4 names the
  // masterlist already shows. It makes no decision: createDetachment /
  // updateDetachment re-run the same pure matcher server-side (a client-side
  // check can always be outrun by a fast submit), and those action files are
  // themselves allowlisted below. Same read-only treatment as the peer
  // detachment map readers above.
  'app/dashboard/admin/clients/detachments/similar-name-actions.ts',

  // Client requirement loaders — read-only: one client's defaults (the detachment form, on mount / company change / Retry) and the
  // client editor's facts. requireAdmin() + the Clients view (editor: edit too) gate. The save (requirements/actions.ts) is rate-limited.
  'app/dashboard/admin/clients/companies/requirements/load-actions.ts',
  // Admin-gated (requireAdmin + requireSectionEdit('clients')) client logo writes
  // (set/remove/public-toggle/partner-since): low-frequency masterlist maintenance
  // on ~67 client rows; the upload itself is browser-direct to storage (RLS
  // admin-only INSERT + 2MB bucket cap), so the actions are cheap DB updates —
  // same treatment as the peer clients admin actions above.
  'app/dashboard/admin/clients/companies/logos/actions.ts',
  // Showcase public-audit snapshot write (markShowcaseAudited, PR6f): admin-gated via
  // requireAdmin + requireSectionEdit('clients'); takes NO client input — recomputes the
  // public feed server-side and upserts ONE app_settings row. Low-frequency manual owner
  // audit action; same treatment as the peer clients admin actions (logos/companies) above.
  'app/(showcase)/dashboard/admin/showcase/preview/actions.ts',
  'app/dashboard/admin/clients/detachments/[id]/dar-enrollment-action.ts',
  // admin-gated (getAdminContext) per-detachment feature toggle — same shape as dar-enrollment-action.
  'app/dashboard/admin/clients/detachments/[id]/arrival-soundoff-action.ts',
  // Pre-existing gap from #658 (Promotion Order print buttons + per-detachment saved
  // date + cluster print), unrelated to this PR — admin-gated, low-frequency masterlist
  // maintenance (saved-date upsert + PDF print). Grandfathered like the peer [id]/ admin
  // actions above; whittle down in a rate-limiting follow-up.
  'app/dashboard/admin/clients/detachments/[id]/promotion-order/actions.ts',
  'app/dashboard/admin/manhour/dar/[detachment_id]/[date]/carry-over-action.ts',
  'app/dashboard/admin/manhour/dar/[detachment_id]/[date]/template-snapshot-action.ts',
  'app/dashboard/admin/manhour/biometrics/[batch_id]/escalate-action.ts',
  // (single-post-recon/escalate-actions.ts used to sit here claiming parity with
  // the biometrics escalate above. That parity was false: the biometrics peer has
  // no bulk variant, while escalateSinglePostBulk loops a client-supplied array
  // with no cap, filing one IAS record per item. Now gated with ias_escalate_bulk.)
  // arrival chronic → IAS escalation: admin-gated via requireSectionEdit('deployment').
  // ⚠️ The "same treatment as the peer single-post escalate" claim this comment
  // used to make is NOT true of its bulk export: escalateArrivalChronicBulk loops
  // a client array with neither the ESCALATE_BULK_CAP nor the ias_escalate_bulk
  // gate its single-post twin now has. It is currently DEAD CODE — a repo-wide
  // grep finds no caller — which is why it was left rather than fixed here. If it
  // is ever wired to a UI it must get both, or be deleted.
  'app/dashboard/admin/deployment/arrival-soundoffs/escalate-actions.ts',
  // "View AO" popup loader (getArrivalAoDetails): read-only — SELECTs guard_movement_reports
  // + resolves filer/reviewer display names, no state mutation. View-gated via
  // canViewSection('deployment'). Same read-only treatment as the map-actions /
  // decision-support / export actions below.
  'app/dashboard/admin/deployment/arrival-soundoffs/ao-actions.ts',

  // Read-only export — no state mutation
  'app/dashboard/admin/manhour/biometrics/[batch_id]/export-action.ts',
  // On-demand list CSV export actions: read-only row fetch, requireAdmin-gated,
  // no writes. One per masterlist/queue surface (mirrors the biometrics export above).
  'app/dashboard/admin/clients/detachments/export-actions.ts',
  'app/dashboard/admin/discipline-cases/export-actions.ts', // relocated from /deployment/ in #275 (Discipline became its own section)
  // Discipline case writes — recordActionTaken / fileIasFromDeviation /
  // setIasGuardExplanation / bulkRecordActionTaken — all RBAC-gated via
  // requireDisciplineEditor(). Exempt as low-volume manual disciplinary work.
  // (The earlier comment listed only the first two and claimed parity with
  // discipline-information/actions.ts, which has no bulk export at all. The bulk
  // one used to silently truncate at 500; it now errors over its cap instead.)
  'app/dashboard/admin/discipline-cases/actions.ts',
  'app/dashboard/admin/deployment/expiring-files/export-actions.ts',
  'app/dashboard/admin/deployment/guard-movement/export-actions.ts',
  'app/dashboard/admin/deployment/guard-request/export-actions.ts',
  // Supervisor-portal Movements & Requests CSV export: read-only, reuses the
  // admin guard-movement/guard-request loaders above, gated via
  // requireSupervisorOrAdmin() + resolveRosterScope() (own-scope only, never
  // trusts client-passed scope ids). Same read-only treatment as the admin
  // export-actions pair immediately above.
  'app/dashboard/supervisors-portal/movements-requests/export-actions.ts',
  'app/dashboard/admin/human-resources/employees/export-actions.ts',
  // SA Payroll Approval queue CSV export — read-only row fetch off
  // v_sa_payroll_dmc_rows, gated by requireSupervisorOrAdmin() (the same role set
  // the page admits). No writes; same category as the export-actions pair above.
  'app/dashboard/reports/admin/sa-payroll/export-actions.ts',
  'app/dashboard/admin/manhour/biometrics/export-actions.ts',
  'app/dashboard/admin/manhour/dtr-divergence/export-actions.ts', // DTR↔sound-off divergence CSV — read-only row fetch, gated by requireAdminSection('manhour'); same category as the biometrics export above.
  'app/dashboard/admin/training/dashboard/export-actions.ts',
  // Refresher lens CSV export — read-only, gated by requireAdminSection('training'); same category as the dashboard export above.
  'app/dashboard/admin/training/refreshers/refresher-export-actions.ts',
  // Recert Analytics cohort-breakdown CSV export — read-only, gated by requireAdminSection('training'); same category as the refresher export above.
  'app/dashboard/admin/training/analytics/recert-analytics-export-actions.ts',

  // Audit / admin one-off operations (low-volume, super-admin only)
  'app/dashboard/admin/audit-log/purge-actions.ts',
  'app/dashboard/admin/settings/impersonation-actions.ts',
  // UIR + Critical Incident soft-delete/restore/purge: every action gates via
  // requireSuperAdminAction() (super-admin only) then uses the service-role client.
  // Share Links hub audit revoke (Management Reorg PR2): revokeShareToken /
  // revokeExpiredShareTokens gate via requireSectionEdit('reports-admin') then
  // use the service-role client to flip revoked_at on an opaque 256-bit token.
  // Admin-only, low-volume manual op — same treatment as the three per-kind
  // (UIR/CI/Inspection) audit-revoke actions this file consolidates; the
  // share-link mint/revoke path itself is rate-limited on the public route.
  'app/dashboard/admin/reports/share-links/actions.ts',
  // Decision-support actions. NOTE: the header this group used to carry claimed
  // "no state mutation", which was FALSE for two of its members — corrected here
  // rather than left as a comment that reads as an audit someone already did:
  //   • duty-gaps-actions.ts — 11 of its exports write (review/bulk-review/
  //     audit-approve on duty_extensions, undertime_reports, unmanned_post_reviews,
  //     plus a recalcDeviations RPC that bulk-mutates dtr_entries). Exempt on
  //     LOW VOLUME (an admin reviewing a bounded deviation queue), not on being
  //     read-only.
  //   • rbtd/decision-support-actions.ts — fileThirdDayUpdate INSERTs and
  //     deleteThirdDayUpdate DELETEs leave_3rd_day_status. Same low-volume basis.
  //     Separately: fileThirdDayUpdate has no role gate at all, only getUser() —
  //     an RBAC gap, not a rate-limit one, and worth its own fix.
  // Notification Settings audience preview: previewNotificationAudience is a
  // read-only resolver mapping a registry row's audience to recipient names —
  // no writes, one click per row expand. NOTE the old comment called it
  // "admin-gated (getAdminAccess)", which was false: getAdminAccess() returns
  // non-null for ANY authenticated session, so `if (!access)` gated nothing and
  // any signed-in guard could read recipient names off the service-role client.
  // It now checks isAdmin/isSuperAdmin/isDepartmentManager explicitly.
  'app/dashboard/admin/notifications/settings/preview-actions.ts',
  'app/dashboard/admin/deployment/guard-movement/forms/rbtd/decision-support-actions.ts',
  'app/dashboard/admin/manhour/manpower-deviation/duty-gaps-actions.ts',
  'lib/guard-requests/decision-support-actions.ts',
  'app/dashboard/admin/activity/actions.ts',  // read-only: fetches + filters activity events, no writes
  'app/dashboard/admin/_ias/ias-history-action.ts',  // read-only: loads ias_records_audit history, no writes; gated via requireDisciplineEditor
  'app/dashboard/admin/manhour/crosscheck-trends/actions.ts',  // read-only: trend RPC fetch + label lookups, no writes; admin-gated via requireAdminSection('manhour')
  'app/dashboard/supervisors-portal/manhour-audits/trends/actions.ts',  // read-only: own-scope trend fetch, no writes; gated via requireSupervisorOrAdmin
  // Layout bell targeted refetch (refreshBellData): read-only — one counts RPC +
  // the recent-20 unread list, no writes. Called by the bell's admin_notifications
  // realtime subscription (600ms debounce) instead of router.refresh(); auth-gated
  // (getAuthUser → null), RLS-scoped to the caller (invoker RPC + invoker view).
  // Same read-only treatment as the other read-only readers above.
  'lib/notifications/bell-refresh-action.ts',
  // SA-home poll pill readers (pollSaUirCount / pollSaSoundoffCount): read-only —
  // head-count SELECTs for the SA's own UIR queue + today's guard sound-offs, no
  // writes. Called by the "▲ N new — tap to refresh" pill on a 60s client poll;
  // auth-gated (getUser → null on unauthenticated), RLS-scoped to the caller.
  // Same read-only treatment as the other read-only readers above.
  'lib/dashboard/role-home/fetchers/sa/poll-actions.ts',
  // DO-home poll pill readers — read-only head counts on a 60s client poll. Same
  // read-only treatment as the SA poll-actions peers.
  'lib/dashboard/role-home/fetchers/discipline-officer/poll-actions.ts',
  // Discipline Cases banner poll (pollDisciplineNewItemsCount) — read-only: three
  // head-count SELECTs behind the page's own view axis (getAdminAccess +
  // canViewSection('discipline'), null on denial), no writes. Same 60s client
  // poll and the same read-only treatment as the DO/SA poll-actions peers above;
  // it exists because this count used to be issued from the BROWSER client,
  // where the page gate constrained it not at all.
  'app/dashboard/admin/discipline-cases/poll-actions.ts',

  // Admin master-list maintenance (low-volume, admin-only)
  'app/dashboard/admin/clients/companies/actions.ts',
  'app/dashboard/admin/clients/detachments/actions.ts',
  // Bulk detachment status set/undo: RBAC-gated via requireSectionEdit('clients')
  // (admin/dept-manager only) + a server-side BULK_CAP; low-volume admin maintenance,
  // same treatment as the peer detachment master-list actions above.
  'app/dashboard/admin/clients/detachments/bulk-actions.ts',
  // Detachment data-remediation inline patches (patchDetachmentFields): RBAC-gated
  // via requireSectionEdit('clients') (admin/dept-manager only) + a strict server-side
  // allow-list of patchable columns (text/date/email-list only); low-volume manual
  // masterlist backfill — same treatment as the peer detachment master-list actions above.
  'app/dashboard/admin/clients/detachments/maintenance/data-completeness/actions.ts',
  // Store data-remediation inline patches (patchStoreFields / bulkPatchStoreFields):
  // RBAC-gated via requireSectionEdit('clients') (admin/dept-manager only) + a strict
  // server-side allow-list of patchable columns; low-volume manual masterlist backfill —
  // same treatment as the sibling detachment data-completeness actions above.
  'app/dashboard/admin/clients/detachments/maintenance/data-completeness/store-actions.ts',
  // Detachment field-history reader (getDetachmentFieldHistory): READ-ONLY — view-gated
  // via requireAdminSection('clients'), SELECTs audit_log rows (limit 50) + a small
  // batched profiles name lookup; no state mutation. Same read-only treatment as the
  // sibling data-completeness actions + the map-actions readers above.
  'app/dashboard/admin/clients/detachments/maintenance/data-completeness/history-actions.ts',
  // Bulk employee movement apply/undo: RBAC-gated via requireSectionEdit('human-resources')
  // (admin/dept-manager only) + a server-side BULK_MOVEMENT_CAP (200) + an atomic RPC;
  // low-volume admin maintenance, same treatment as the detachment bulk above.
  'app/dashboard/admin/human-resources/employees/list/bulk-actions.ts',
  // Bulk reassign guards off terminated detachments: files assignment_order
  // movements via the SAME atomic RPC (bulk_apply_guard_movement) as the employees
  // bulk above; RBAC-gated via requireSectionEdit('deployment') (admin/dept-manager
  // only) + a server-side re-scope to the live terminated set + BULK_MOVEMENT_CAP
  // (200); low-volume admin maintenance, same treatment as the employees bulk above.
  'app/dashboard/admin/anomalies/guards-terminated-detachment/actions.ts',
  // Bulk reassign guards off a CLOSED-store detachment: exact clone of the
  // terminated bulk above — RBAC-gated via requireSectionEdit('deployment')
  // (admin/dept-manager only) + a server-side re-scope to the live closed-store
  // eligible set + BULK_MOVEMENT_CAP + the same atomic RPC; low-volume admin
  // maintenance, same treatment as the terminated bulk.
  'app/dashboard/admin/anomalies/closed-store-active-guards/actions.ts',
  'app/dashboard/admin/clients/detachments/[id]/dar-coverage-actions.ts',
  'app/dashboard/admin/clients/detachments/[id]/idofs/actions.ts',
  'app/dashboard/admin/clients/detachments/[id]/posts/actions.ts',
  // The tab's one-person writes: admin role + Clients edit; low-volume admin maintenance.
  'app/dashboard/admin/clients/detachments/[id]/supervisors-tab/mutations.ts',
  // Per-detachment Duty Detail Order generate/void (PR2): RBAC-gated via
  // requireSectionEdit('clients') (admin/dept-manager only); low-volume manual
  // monthly PNP-document generation + soft-delete (void) on the detachment_ddos
  // table — same treatment as the peer [id]/ detachment admin actions above.
  'app/dashboard/admin/clients/detachments/[id]/ddo/actions.ts',
  // DDO command-center bulk generation (Materials PR A): RBAC-gated via
  // requireSectionEdit('materials') (admin/dept-manager only); loops the SAME
  // createDetachmentDdo core as the per-detachment action above for the missing /
  // selected set — low-volume manual monthly PNP-document generation, same
  // treatment as the per-detachment DDO action.
  'app/dashboard/admin/materials/duty-detail-order/actions.ts',
  // Supervisor DDO regeneration request (Materials PR B): RBAC-gated via
  // requireSupervisorOrAdmin() + app-layer detachment-scope check; dedup'd to one
  // open request per detachment. Low-volume manual "roster changed" flag that
  // inserts a tiny ddo_regen_requests row + an admin notification — same low-volume
  // manual treatment as the peer DDO admin actions above.
  'app/dashboard/supervisors-portal/ddo/actions.ts',
  'app/dashboard/admin/clients/payroll-periods/actions.ts',
  'app/dashboard/admin/clients/batches/billing-actions.ts',
  'app/dashboard/admin/clients/batches/payroll-actions.ts',
  'app/dashboard/admin/clients/idof/(hub)/augmentation/actions.ts',
  // Augmentation approve/reject/unapprove/end-date/closeout: admin-gated via
  // requireSectionEdit('reports-admin') (approve materialises an IDOF ledger row
  // atomically), low-frequency review actions — grandfathered like the peer
  // daily-reports/actions.ts and other admin-gated action files above.
  'app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-actions.ts',
  // READ-ONLY READER category. Its single export, getReviewContext, loads one proposal's
  // live posts / IDOF entries / areas so an expanded queue row can render the review panel.
  // It performs no write of any kind, and is gated on the VIEW axis (getAdminAccess +
  // canViewSection('clients')), so the worst a caller can do is re-read data the same gate
  // already lets them see on the page. The feature's actual writes live in
  // lib/post-proposals/actions.ts, whose saveProposalDraft IS gated —
  // gate('post_proposal_save', …) — because that one replaces up to ~134 item rows per call.
  'app/dashboard/admin/clients/idof/(hub)/post-proposals/actions.ts',
  'app/dashboard/admin/master-lists/store-types/actions.ts',
  'app/dashboard/admin/master-lists/stores/actions.ts',
  'app/dashboard/admin/master-lists/stores/duty-actions.ts',
  // Bulk "Resolve all drift" (bulkResolveDrift): admin-only — requireAdmin +
  // requireSectionEdit('clients') — loops per drifting store-shift and delegates
  // each write to matchIdofHours (idofs/actions.ts) or saveDutyShift
  // (duty-actions.ts), both already-allowlisted admin action files. Low-volume
  // manual masterlist maintenance; same treatment as the peer bulk-actions /
  // mark-returned-actions (which likewise delegate to per-item gated cores).
  'app/dashboard/admin/master-lists/stores/bulk-drift-actions.ts',
  'app/dashboard/admin/master-lists/stores/temp-out-actions.ts',
  'app/dashboard/admin/human-resources/supervisors/allowance/actions.ts',
  'app/dashboard/admin/settings/actions.ts',
  // admin-gated useActionState settings write (SLA hours) — same shape/treatment as the peer settings actions.
  'app/dashboard/admin/manhour/settings/actions.ts',
  'app/dashboard/admin/settings/admin-classifications/actions.ts',
  'app/dashboard/admin/settings/allowance-tiers/actions.ts',
  'app/dashboard/admin/settings/promotion-order/actions.ts',
  // Notification registry config + per-dept manager assignment: admin-gated
  // settings writes (super_admin/department_manager via in-action getAdminAccess;
  // manager-assign is super_admin-only) — same shape/treatment as the peer
  // admin/settings actions above.
  'app/dashboard/admin/notifications/settings/actions.ts',
  'app/dashboard/admin/soundoff-duplicates/actions.ts',
  'app/dashboard/admin/users/actions.ts',

  // Notifications (high-volume reads + low-volume writes mostly)
  'app/dashboard/notifications/actions.ts',
  'app/dashboard/settings/actions.ts',  // Self-service user preferences (low-volume, RLS own-row)
  'lib/settings/nav-open-groups-actions.ts',  // Self-service sidebar open groups — same own-row user_preferences upsert; the client debounces a burst of toggles into one save (NavGroupMemory, 800 ms)
  'lib/settings/single-key-shortcuts-actions.ts',  // Self-service single-key shortcuts switch — a one-boolean own-row user_preferences upsert, fired only by a deliberate click on a switch (help screen / Settings)
  'lib/settings/pinned-pages-actions.ts',  // Self-service favourite pages — same own-row user_preferences upsert, ≤12 hrefs, writes serialized client-side (FavouritesProvider)
  'app/dashboard/admin/notifications/actions.ts',
  'app/dashboard/supervisors-portal/notifications/actions.ts',  // supervisor inbox read/dismiss (DAR PR #64); low-volume, RBAC-scoped
  // Admin notification per-user read-state toggles (mark read/unread/all) +
  // un-acknowledge: admin-gated via requireAdmin(), per-user RLS-scoped writes to
  // admin_notification_reads; low-abuse, same treatment as the peer notification actions.
  'lib/notifications/inbox-read-actions.ts',
  // Unified inbox read-state toggles (mark read/unread routed per source):
  // admin-gated via requireAdmin(), per-user RLS-scoped writes; same treatment
  // as the peer inbox-read-actions.ts.
  'lib/notifications/unified-read-actions.ts',

  // DMC (Plan D1, relocated to manhour): admin actions are RBAC-gated via requireSectionEdit
  // (low-volume, admin/dept-manager only); the client signing portal is rate-limited at the
  // middleware layer via the client_portal per-IP quota, not in the action body.
  'app/dashboard/admin/manhour/dmc/actions.ts',
  'app/client-portal/dmc/[token]/actions.ts',
  'app/notifications/unsubscribe/actions.ts',

  // Reports — REVIEW/ADMIN paths only. The field-SUBMISSION actions that used to
  // sit in this group (SA sound-off, the four SA inspection forms, other-activity,
  // critical incident, beyond-12-hours) are
  // gone from this list: they were the offline replay handlers, and they are now
  // gated. What is left is the reviewer half — an admin/SA acting on a report that
  // someone else already filed, which is bounded by inbound report volume.
  // Per-record admin/self edit on one accessibility report (delete/update); not a
  // list or bulk action.
  'app/dashboard/admin/deployment/accessibility/actions.ts',
  // Form tab Save: one admin-tier editor writing ONE settings row (a handful of saves per sitting), behind the admin-tier +
  // Deployment-edit gate in the action AND in the definer RPC, with a revision compare-and-swap that refuses a repeated stale save.
  'app/dashboard/admin/deployment/accessibility/form-settings-actions.ts',
  // SA-payroll review queue: approve / send-back / delete one DMC per pay period.
  // Reviewer-side, per-period cadence.
  'app/dashboard/reports/admin/sa-payroll/actions.ts',
  // UIR review queue (approve/revise/reject/reassign): the SA/admin REVIEWER side
  // of a UIR, not the filing side — guard-side submitGuardUIR is already gated
  // with uir_submit. Volume is bounded by how many UIRs guards actually file, and
  // the bulk paths carry their own BULK_CAP / REASSIGN_CAP.
  'app/dashboard/reports/securityassistant/uir/actions.ts',
  // UIR Statistics tab: getUirStatsAction / getUirStatsRowsAction, both pure
  // reads (one aggregate RPC call, one keyset row page) behind requireSaOrAdmin
  // + the admin view axis (canViewSection('reports-admin')). No writes, no
  // external paid calls, no client-driven loop faster than a filter click.
  // Same read-only treatment as the peer report-export readers above.
  'app/dashboard/reports/securityassistant/uir/stats/actions.ts',
  // Critical Incident Statistics tab: getCiStatsAction / getCiStatsNowAction /
  // getCiStatsRowsAction, all pure reads (RPC aggregates + a keyset row page)
  // behind requireSaOrAdmin + the admin view axis (canViewSection('reports-sa')).
  // No writes, no external paid calls, no client-driven loop faster than a
  // filter click. Same read-only treatment as its UIR Statistics sibling above.
  'app/dashboard/reports/securityassistant/critical-incident/stats/actions.ts',
  // Non-compliance tables: loadNonCompliancePage (one page of one table) + exportNonComplianceBatch (one keyset batch of the
  // Excel export, up to ~8 sequential calls for an All range). Both pure reads behind the report pages' own authorization
  // (requireSectionView('reports-sa') + signed-in + admin-tier/supervisor/SA role rule; denials throw) with the scope re-resolved
  // on the server. No writes, no paid external calls, no client-driven loop faster than a pill/pager click or one export walk
  // (a per-user cap could only throttle a legitimate export). Same read-only treatment as the UIR / CI Statistics readers above.
  'app/dashboard/reports/securityassistant/_shared/noncompliance-actions.ts',

  // Supervisor portal
  // Thin wrapper: `submitGuardMovement` delegates 100% to submitMovement, which
  // calls gate('movement_submit', …) itself. Gating here would double-charge.
  'app/dashboard/supervisors-portal/roster/movement-actions.ts',
  // Roster grid edits (position / remarks / 3rd-day log / leave application):
  // supervisor-scoped, committed on blur rather than per keystroke, one row at a
  // time. NOTE: several exports here have no in-action auth check at all and lean
  // entirely on RLS — a real gap, but an RBAC one, not a rate-limit one.
  'app/dashboard/supervisors-portal/roster/actions.ts',

  // HR / employee actions (low-volume admin)
  'app/dashboard/admin/human-resources/employees/actions.ts',
  'app/dashboard/admin/human-resources/employees/[id]/discipline-information/actions.ts',
  'app/dashboard/admin/human-resources/employees/[id]/supervisor-profile-actions.ts',
  // HR-file record tabs (Sprint 6 PR1): admin-gated writes via
  // requireSupervisorOrAdmin() + requireSectionEdit('human-resources'),
  // low-volume; same shape/treatment as the discipline-information actions above.
  'app/dashboard/admin/human-resources/employees/[id]/work-experience/actions.ts',
  'app/dashboard/admin/human-resources/employees/[id]/appraisals/actions.ts',
  'app/dashboard/admin/human-resources/employees/[id]/background-investigation/actions.ts',
  'app/dashboard/admin/human-resources/employees/[id]/uniform-releases/actions.ts',
  // Employee offenses/warnings tab (PR2): same access gating pattern as the
  // above HR-file actions (requireSupervisorOrAdmin + requireSectionEdit('human-resources')),
  // low-volume manual entry — admin records disciplinary offenses one at a time.
  'app/dashboard/admin/human-resources/employees/[id]/offenses/actions.ts',

  // Manhour (biometric ingestion)
  'app/dashboard/admin/manhour/biometrics/[batch_id]/actions.ts',
  'app/dashboard/admin/manhour/biometrics/upload/actions.ts',

  // Deployment + DAR admin batch operations (DAR dashboard relocated
  // /deployment/dar → /manhour/dar; same admin-gated grandfathered actions)
  // DAR encoding: saveDARDraft / submitDAR batch EVERY post×shift row of a
  // detachment-date into a single upsert (see buildRows in DARForm) — one call
  // per Save/Submit click, not one per row. photo-actions.ts, the one genuinely
  // per-item write in this family, has been gated and removed from this list.
  'app/dashboard/admin/manhour/dar/[detachment_id]/[date]/actions.ts',
  'app/dashboard/admin/manhour/dar/dar-dashboard-actions.ts',
  'app/dashboard/admin/deployment/demand/actions.ts',
  // Inherited from main (added by another PR's guard-movement import work);
  // admin-gated bulk import — grandfathered like the peer admin batch actions.
  'app/dashboard/admin/deployment/guard-movement/import/actions.ts',
  'app/dashboard/admin/deployment/guard-request/actions.ts',

  // Allowance / deviations (admin-driven)
  'lib/allowance/cross-detachment-actions.ts',
  'lib/allowance/history-actions.ts',
  'lib/deviations/actions.ts',

  // IAS correction (void / un-void / edit): RBAC-gated via requireDisciplineEditor
  // (super_admin / department_manager / discipline_officer only), low-volume manual
  // corrections on the service-role admin client; same treatment as the peer
  // admin-gated escalate actions above.
  'lib/ias/correction-actions.ts',

  // Saved Views: admin-gated, low-risk per-user/team filter-view prefs.
  'lib/queue-views/saved-views-actions.ts',

  // AWOL Batch: admin deployment-gated (requireSectionEdit('deployment')), low-volume weekly batch operations.
  'app/dashboard/admin/deployment/awol-notices/batch/actions.ts',
  // AWOL Settings: admin deployment-gated (requireSectionEdit('deployment')), low-volume settings writes.
  'app/dashboard/admin/deployment/awol-notices/settings/actions.ts',

  // Bulk "Mark returned (AO)" for status-only tracker rows: delegates to submitMovement
  // which calls gate('movement_submit', ...) internally for EACH guard — rate-limiting
  // is already enforced per-submission at the call-site level. This outer action is
  // admin-only (requireSectionEdit('deployment') fires inside submitMovement), low-volume
  // manual bulk close, same treatment as the peer awol-notices actions above.
  'app/dashboard/admin/deployment/guard-movement/tracker/mark-returned-actions.ts',

  // Bulk "File missing record" backfill for status-only tracker rows: delegates to
  // submitMovement per row, which runs the movement_submit gate (300/hr per user) +
  // requireSectionEdit('deployment') per filing; admin-only, low-volume (≤42-row
  // one-time cohort + biweekly reseed stragglers). Same treatment as
  // mark-returned-actions above.
  'app/dashboard/admin/deployment/guard-movement/tracker/backfill-actions.ts',

  // "Select all matching" resolver + recount for the Guard Movements queue: READ-ONLY (no writes,
  // no side effects), fail-closed behind requireAdminSectionEdit('deployment'), hard-capped (read
  // ceiling + 200-row action cap, see lib/movements/resolve-selection.ts). The bulk WRITE it feeds
  // (bulkTransitionMovements in actions.ts) is RBAC-gated by requireAdminSectionEdit and capped at 200 rows. Same read-only
  // treatment as the export-actions pair above.
  'app/dashboard/admin/deployment/guard-movement/bulk-resolve.ts',

  // Post Inspections settings (config/quadrants/assignments/round-windows).
  // ⚠️ The comment here used to say these use "a local `gate()` helper, not the
  // @/lib/rate-limit/wrap import this scan looks for", which implied a
  // differently-named rate limiter. There isn't one. That local `gate()` is just
  // `requireAdmin() + requireSectionEdit('post-inspections')` — pure RBAC. The
  // name collides with the rate-limit `gate()`, nothing more; lib/admin-rbac/
  // require.ts says so itself ("Rate limiting stays in the calling action").
  // These are exempt on being low-volume admin settings writes, full stop.
  // The genuinely high-frequency path in this feature — a supervisor filing one
  // check per post per round — lives in supervisors-portal/inspections/actions.ts
  // and IS gated with inspection_submit, so the limit is where it needs to be.
  'app/dashboard/admin/reports/post-inspections/actions.ts',
  // Form-builder writes (PR2): same requireAdmin() + requireSectionEdit('post-inspections')
  // gate as the settings actions above; low-volume manual admin authoring.
  'app/dashboard/admin/reports/post-inspections/[detachmentId]/form/actions.ts',
  // Audit-page actions (PR4): two read-only drawer fetches gated requireAdmin() +
  // canViewSection('post-inspections'), plus the amend write gated requireAdmin() +
  // requireSectionEdit('post-inspections') with an optimistic lock — low-volume
  // manual admin corrections, same treatment as the settings/form actions above.
  'app/dashboard/admin/reports/post-inspections/compliance/actions.ts',

  // Findings worklist actions (PR5): fetch is read-only gated requireAdmin() +
  // canViewSection('post-inspections'); status change + backfill gated
  // requireAdmin() + requireSectionEdit('post-inspections') with an optimistic
  // lock on the finding's prior status — low-volume manual admin worklist
  // management, same treatment as the audit-page/settings actions above.
  'app/dashboard/admin/reports/post-inspections/findings/actions.ts',

  // Detachment Areas canonical CRUD + setAreaLead (PR3): area writes go to
  // inspection_quadrants (name/colour/sort_order) and inspection_assignments
  // (area lead), gated via requireAdmin() — same admin-gated, low-volume manual
  // area/lead maintenance as the peer Post Inspections quadrant actions above
  // and the detachment-posts actions (both allowlisted). Called from the DAR
  // "Manage areas" drawer; no high-frequency write path.
  'lib/detachment-areas/actions.ts',

  // IDOF sheet import workbench: every action gates via requireAdmin() +
  // requireSectionEdit('clients') (a local `gate()` helper, not the
  // @/lib/rate-limit/wrap import this scan looks for) — same treatment as the
  // peer Post Inspections settings actions above. Low-volume manual import
  // tool (one-off backfill, not a high-frequency write path).
  'app/dashboard/admin/clients/detachments/maintenance/idof-import/actions.ts',

  // ════════════════════════════════════════════════════════════════════════
  // 2026-09-11 — brought into scope when the glob widened from the
  // `*-action(s).ts` filename convention to every `'use server'` module.
  //
  // 59 modules were invisible; 10 of them wrote, and those were GATED rather
  // than listed here (lib/dar/save-handover.ts, lib/dmc-add-guard.ts,
  // lib/employees/reclassify.ts, lib/deployment-soundoff/record.ts,
  // lib/dashboard/{user-prefs,owner-announcements}.ts,
  // lib/dashboard/actions/{inbox,my-sites,launchpad-prefs}.ts and
  // app/…/guard-movement/actions-ias.ts). The 49 below are the read-only
  // remainder, every one read and checked individually.
  //
  // Category (a) — read-only reader/export, no state mutation — unless the
  // entry says otherwise.
  // ════════════════════════════════════════════════════════════════════════

  // Detachment command drawer + panel: selects and read RPCs
  // (get_experience_stock_series, get_experience_snapshot) behind
  // getAdminAccess() + canViewSection('clients'). One call per drawer open.
  'app/dashboard/admin/clients/detachments/command-drawer-data.ts',
  'app/dashboard/admin/clients/detachments/panel-data.ts',

  // Map CSV exports — one call per "Export" click, requireAdmin() +
  // canViewSection. heat/workforce use the service-role client to reach
  // read-only SECURITY DEFINER RPCs (workforce_lens_live_counts,
  // workforce_rtb_stale_counts, workforce_lens_history, map_heat_*) that no
  // longer carry the authenticated grant; no write follows.
  'app/dashboard/admin/clients/detachments/map/critically-short-export.ts',
  'app/dashboard/admin/clients/detachments/map/heat-export.ts',
  'app/dashboard/admin/clients/detachments/map/workforce-export.ts',

  // Renders the IAS PDF from reads only — requireDisciplineViewer(). The
  // record-WRITING sibling in the same directory (actions-ias.ts) is gated on
  // ias_record_save; this one mutates nothing.
  'app/dashboard/admin/deployment/guard-movement/actions-ias-pdf.tsx',

  // Storage signed-URL minter for an already-stored HR document, and the
  // employees-list panel reader. Both requireAdmin() +
  // canViewSection('human-resources'); createSignedUrl writes no row and
  // creates no file.
  'app/dashboard/admin/human-resources/employees/[id]/_shared/hr-documents.ts',
  'app/dashboard/admin/human-resources/employees/list/panel-data.ts',

  // V3 admin-dashboard card / pill / drill-down readers. All 32 were read:
  // every export is select/count/read-RPC only (the RPCs found were
  // get_cron_job_runs, ci_stats_now and workforce_lens_live_counts, all
  // reads), and every export calls requireAdmin() — except kpi-sparklines
  // (getAdminUserId(), the same admin gate) and rtb-hotspots (requireAdmin()
  // plus a deployment|discipline classification check, degrading to empty
  // rather than throwing). rtb-hotspots is the one that uses the service-role
  // client, and only to reach a read-only DEFINER RPC.
  'lib/dashboard/actions/augmentation-exposure.ts',
  'lib/dashboard/actions/awol-summary.ts',
  'lib/dashboard/actions/beyond-12-awaiting-ack.ts',
  'lib/dashboard/actions/beyond-12-hour-breaches.ts',
  'lib/dashboard/actions/critical-alerts.ts',
  'lib/dashboard/actions/critical-incidents.ts',
  'lib/dashboard/actions/dar-submission-missing.ts',
  'lib/dashboard/actions/ddo-automation-status.ts',
  'lib/dashboard/actions/ddo-compliance.ts',
  'lib/dashboard/actions/dmc-cells-pending.ts',
  'lib/dashboard/actions/dmc-deadlines-today.ts',
  'lib/dashboard/actions/dtr-confirmations-pending.ts',
  'lib/dashboard/actions/guards-multiple-logins.ts',
  'lib/dashboard/actions/idof-gaps-now.ts',
  'lib/dashboard/actions/kpi-sparklines.ts',
  'lib/dashboard/actions/lacking-regular-guards.ts',
  'lib/dashboard/actions/lacking-relievers.ts',
  // launchpad.ts is category (a) for getLaunchpadCounts, but note its second
  // export: safeCount is a generic try/catch wrapper whose only parameter is a
  // FUNCTION, so it is not meaningfully invocable across the Flight boundary,
  // it reads nothing itself, and it is exported only for its own unit test. It
  // already carries an in-file `authz-ok:` making that argument.
  'lib/dashboard/actions/launchpad.ts',
  'lib/dashboard/actions/mcdo-shift-mix.ts',
  'lib/dashboard/actions/ops-pill-details.ts',
  'lib/dashboard/actions/ops-pills.ts',
  'lib/dashboard/actions/out-guards.ts',
  'lib/dashboard/actions/overdue-nc-tags.ts',
  'lib/dashboard/actions/payroll-batches-at-cutoff.ts',
  'lib/dashboard/actions/pending-guard-movements.ts',
  'lib/dashboard/actions/pending-guard-requests.ts',
  'lib/dashboard/actions/ps-shift-mix.ts',
  'lib/dashboard/actions/rtb-hotspots.ts',
  'lib/dashboard/actions/sa-stores-overdue.ts',
  'lib/dashboard/actions/salary-release-today.ts',
  'lib/dashboard/actions/sas-do-overdue.ts',
  'lib/dashboard/actions/uirs-open.ts',
  'lib/dashboard/actions/uniform-releases-pending.ts',

  // Per-detachment health readers — requireSupervisorOrAdmin() +
  // getAccessibleDetachmentIds() intersect. compute_dtr_shift_sums is a
  // read/sum RPC. One call per detachment card or drawer render.
  'lib/detachment-health/period-delta.ts',
  'lib/detachment-health/soundoff-compliance.ts',

  // Typeahead search backends for DetachmentPicker / EmployeePicker, and the
  // DMC "Add Guard" empty-search fallback. requireSaOrAdmin() on every export,
  // reads only. These ARE per-keystroke, which is why the debounce matters:
  // each primary consumer wraps the call in a setTimeout
  // (DetachmentPicker.tsx, EmployeePicker.tsx, AddGuardToDmcModal.tsx). Left
  // un-gated because a per-user cap on the picker search would break the
  // pickers CLAUDE.md invariant #9 mandates everywhere — if these ever need
  // bounding, it belongs in the debounce, not in a quota that makes a form
  // unusable for the rest of the hour.
  'lib/detachment-search.ts',
  // Admin Cmd-K company search (searchClients): same reads-only requireSaOrAdmin() shape and the same debounced
  // per-keystroke caller (components/cmdk/CmdKResults.tsx) as lib/detachment-search.ts, so the same reasoning applies.
  'lib/client-search.ts',
  'lib/dmc/lookup-out-guards.ts',
  'lib/employee-search.ts',

  // DTR/DMC cell sound-off details (loadDtrCellSoundoffs): READ-ONLY, one call per
  // clicked grid cell (the pages used to ship these details in the RSC payload).
  // Gated per surface like the pages it serves — requireSectionView('reports-sa') +
  // admin/SA/supervisor role + getSaActionableDetachmentIds scope, or
  // requireSupervisorOrAdmin + the portal's detachment set — and every id must belong
  // to the authorised detachment. A per-user quota would make opening cards fail for
  // the rest of the window; the read is bounded to 1-3 ids by input validation.
  'lib/dmc/soundoff-summary-action.ts',
  // The McDonald's DTR cell's "Store & compliance" section: same gate and scope as the sound-off card above (lib/dmc/cell-scope.ts),
  // reads for ONE (guard, date) cell, one call per card open.
  'lib/dmc/cell-compliance-action.ts',
  // The Sound-off board's guard box, UIR tab: READ-ONLY, one guard's one month, one call per tab open or month change. Same gate and
  // scope as the two above (lib/dmc/cell-scope.ts) plus requireSaOrAdmin(); input ids and dates are validated first.
  'lib/dmc/guard-uir-month-action.ts',

  // Cmd-K people/site search for supervisors and SAs: requireSAScope() + the caller's own
  // detachments (server-resolved), reads only, one debounced call per palette keystroke
  // (CmdKResults, 150ms) — the same reasoning as the picker backends above.
  'lib/cmdk/portal-search.ts',

  // Employee episode/timeline reader — getAdminAccess() +
  // canViewSection('human-resources'), selects only.
  'lib/episodes/load.ts',

  // Co-guard vote detail reader, opened with the CoguardsModal. Reads only;
  // its authorization is an inline relationship-or-admin check that already
  // carries an in-file `authz-ok:`. The voting WRITE lives elsewhere.
  'lib/guard-requests/vote-queries.ts',

  // Category (b), not (a): resolvePageDefaultRedirect() itself only reads, but
  // it calls getOrCreatePrefs(), whose first-load upsert creates the
  // dashboard_user_prefs row. That write now funnels through the gated
  // lib/dashboard/user-prefs.ts. getOrCreatePrefs is deliberately the one
  // export there left un-capped, because it runs on the RENDER path of five
  // queue pages — a quota on it would fail a page load rather than a runaway
  // write, and the write itself is a single idempotent ON CONFLICT (user_id).
  'lib/queue-views/page-defaults.ts',

  // read-only: group change history (store_group_renumber_log, admin RLS)
  'lib/store-groups/history-actions.ts',

  // Rate-limited TRANSITIVELY, not exempt: every write (add / rename / delete / undo)
  // goes through gateOptionList(…, charge = true) → activeAccountGateTail
  // (lib/option-lists/gate-core.ts), which calls gate('default_server_action', …)
  // after the auth checks — the tail shared with the NCT-label and store-type inline
  // actions. The two fetch* reads are not charged. This scan only sees a direct
  // @/lib/rate-limit/wrap import, so the file is listed here.
  'lib/option-lists/actions.ts',

  // Rate-limited TRANSITIVELY, not exempt: revertMovementAndReassign spends the movement_submit token up front through
  // reserveMovementQuota (lib/movements/quota-reservation.ts, which calls gate('movement_submit', …) and refuses the whole
  // two-step when the bucket is spent), and step (b)'s submitMovement redeems that reservation instead of gating a second
  // time (R1-B1, #2139). This scan only sees a direct @/lib/rate-limit/wrap import, so the file is listed here.
  'lib/movements/revert-reassign-actions.ts',
])

/**
 * Is `'use server'` this module's top-of-file DIRECTIVE — i.e. the first thing
 * in the file that is not whitespace or a comment?
 *
 * The scan used to ask `content.includes("'use server'")`, which is the
 * question "does this file MENTION the directive", not "is this a server
 * module". The two only stayed in agreement because the old globs were narrow
 * enough never to reach a file that talks ABOUT the directive in prose. They
 * part company the moment the glob widens: measured on 2026-09-11, 57 files in
 * app/ + lib/ + components/ mention `'use server'` only inside a comment —
 * `lib/detachment-statuses.ts` ("...because that file is `'use server'`"),
 * `lib/experience/constants.ts` ("dependency-free (no 'use server' ...)"),
 * `lib/map-lenses/buckets.ts`, and so on. Accepting the naive check here would
 * have added all 57 to this ratchet as phantom un-gated actions, and the only
 * way to quieten them would have been 57 false ALLOWLIST entries.
 *
 * Same family as the #1084 marker bug: a guard that reads raw text is asking
 * "does this LOOK like X", which diverges from "is this X" wherever the
 * language has a construct that can contain the text. The fixture block below
 * drives this both ways, including a control proving the ordinary spelling is
 * still seen — without that control, "no false positives" proves nothing,
 * because a matcher that matched nothing would report it too.
 */
export function hasUseServerDirective(src: string): boolean {
  let i = 0
  // A directive prologue may only be preceded by whitespace and comments.
  while (i < src.length) {
    const ch = src[i]
    if (ch === '﻿' || /\s/.test(ch)) { i++; continue }
    if (src.startsWith('//', i)) {
      const nl = src.indexOf('\n', i)
      if (nl === -1) return false
      i = nl + 1
      continue
    }
    if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i)
      if (end === -1) return false
      i = end + 2
      continue
    }
    break
  }
  return /^(['"])use server\1\s*;?/.test(src.slice(i))
}

describe('hasUseServerDirective', () => {
  // CONTROL: the ordinary spelling must be seen. A matcher that stopped
  // matching anything would report zero false positives too, so every
  // "correctly ignored" case below is worthless without this.
  it('sees the plain directive', () => {
    expect(hasUseServerDirective("'use server'\nexport async function a() {}")).toBe(true)
    expect(hasUseServerDirective('"use server"\n')).toBe(true)
    expect(hasUseServerDirective("'use server';\n")).toBe(true)
  })

  it('sees it after a leading comment block or blank lines', () => {
    expect(hasUseServerDirective("// lib/x.ts\n// notes\n\n'use server'\n")).toBe(true)
    expect(hasUseServerDirective("/* header\n   more */\n'use server'\n")).toBe(true)
    expect(hasUseServerDirective("\n\n\t'use server'\n")).toBe(true)
  })

  // The 57 files this exists for.
  it('ignores a mention inside a comment', () => {
    expect(hasUseServerDirective("// because that file is `'use server'`\nexport const A = 1\n")).toBe(false)
    expect(hasUseServerDirective("/* dependency-free (no 'use server') */\nexport const A = 1\n")).toBe(false)
    expect(hasUseServerDirective("export const A = 1\n// 'use server' lives in the sibling\n")).toBe(false)
  })

  it('ignores it once real code has started', () => {
    expect(hasUseServerDirective("import x from 'y'\n'use server'\n")).toBe(false)
    expect(hasUseServerDirective("export const s = 'use server'\n")).toBe(false)
  })

  it('is false for an empty or comment-only file', () => {
    expect(hasUseServerDirective('')).toBe(false)
    expect(hasUseServerDirective('// only a comment')).toBe(false)
  })
})

// Every `'use server'` module under these roots is in scope. The previous globs
// were `actions.ts` / `*-actions.ts` / `*-action.ts` only, which is a FILENAME
// convention rather than a property of the module — so a server action in a file
// named anything else was invisible to this ratchet. That blind spot cost
// something: lib/dar/save-entry.ts sat in it, un-gated, and on 2026-09-04 a
// client holding an unsatisfiable optimistic lock drove it hard enough to help
// pin production CPU for six days. Nothing in this file would have said it was
// missing. Measured when the glob was widened: 288 `'use server'` modules exist,
// 224 of which the old globs saw — 64 were invisible, 59 of those un-gated.
const SCAN_ROOTS = [
  'app/**/*.ts',
  'app/**/*.tsx',
  'lib/**/*.ts',
  'lib/**/*.tsx',
  'components/**/*.ts',
  'components/**/*.tsx',
]

// Floor, not an exact count: a new action should not have to touch this number,
// but a glob or matcher regression that silently shrinks the scan set must fail
// rather than read as "no violations". Measured 288 on 2026-09-11, 290 on
// 2026-09-16 — the corpus only grows, so the floor is re-cut on each measurement
// to keep the cushion at ~10 rather than letting it widen into a floor that
// could no longer catch a regression. A 270 floor against a 290 corpus would sit
// through a glob losing 6% of the tree.
const MIN_SERVER_MODULES = 280

// The scan globs three source trees and reads every globbed file off disk to
// find the `'use server'` modules — ~4,000 files read for ~290 modules, 548ms
// standalone when first measured. Under the full CI suite it contends with
// every other worker for the same disk and blew the 5s default on the first
// nightly (run 35019148479, 1108/1109 files passed), turning main red for a
// reason the failure output never named: a Vitest timeout says only "test timed
// out in 5000ms". Two changes, so that never recurs silently:
//   * SCAN_TIMEOUT_MS — the `it()` timeout below, generous enough that CI
//     contention alone can never trip it.
//   * MAX_SCAN_MS — a soft ceiling asserted AFTER the scan, so a genuine
//     slowdown (a tree that grew an order of magnitude, a matcher gone
//     quadratic) fails with the measured duration instead of an opaque timeout.
// Two full scans can run back to back (see the retry in the test), so the
// `it()` timeout covers both ceilings with room to spare.
const SCAN_TIMEOUT_MS = 60000
const MAX_SCAN_MS = 10000

// One full pass: glob + read every `'use server'` module. Returns the findings
// and how long the IO-bound part took.
async function runScan() {
  const scanStartedAt = Date.now()
  const files = await glob(SCAN_ROOTS, {
    cwd: process.cwd(),
    ignore: [
      '**/node_modules/**',
      '**/.next/**',
      '**/__tests__/**',
      '**/*.test.ts',
      '**/*.test.tsx',
    ],
  })

  const missing: string[] = []
  const obsoleteAllowlistEntries: string[] = []
  const seenAllowlistEntries = new Set<string>()
  let serverModules = 0

  // Read every file in one batch, not one `await` per file. Awaited in a loop,
  // each of the ~4,000 reads is its own round trip through the event loop and
  // libuv's thread pool, and under load every hop waits to be scheduled again:
  // measured 2026-10-08 (4,045 files, load ~28) 4.2-4.4s awaited one by one vs
  // 0.6-0.9s batched; starved at background priority 67-142s vs 24s. The
  // 60.3s timeout in the load-55 full run of 2026-10-08 was this loop, twice
  // (the retry below). Same files, same order, same checks — only the IO is
  // batched.
  const sorted = files.sort()
  const contents = await Promise.all(sorted.map((file) => readFile(file, 'utf-8')))
  for (const [i, file] of sorted.entries()) {
    const content = contents[i]
    // Not a server-action file. Deliberately the DIRECTIVE, not a substring
    // match — see hasUseServerDirective above.
    if (!hasUseServerDirective(content)) continue
    serverModules++

    // The signal: an import from @/lib/rate-limit/wrap. This is more
    // robust than a naive `gate(` regex which false-positives on the word
    // "gate" in comments ("Admin-only gate ...").
    const hasGate = /from\s+['"]@\/lib\/rate-limit\/wrap['"]/.test(content)
    const isAllowlisted = ALLOWLIST.has(file)

    if (isAllowlisted) {
      seenAllowlistEntries.add(file)
      // Allowlisted file that NOW has a gate — entry is obsolete, can be removed.
      if (hasGate) obsoleteAllowlistEntries.push(file)
      continue
    }

    if (!hasGate) missing.push(file)
  }

  // Everything above this line is glob + file IO; everything below is cheap
  // in-memory comparison. Measure the part that can actually get slow.
  const scanMs = Date.now() - scanStartedAt
  return { files, missing, obsoleteAllowlistEntries, seenAllowlistEntries, serverModules, scanMs }
}

describe('Rate-limit enforcement scan', () => {
  it('every server action file calls gate() or withRateLimit() OR is in ALLOWLIST', async () => {
    // The ceiling is a wall clock over disk IO, so it measures machine load as
    // much as the scan: it hit 10,973ms in a parallel full-suite run while the
    // same scan takes ~300-600ms alone. CPU time can't stand in (the cost is
    // async IO wait, not CPU) and a calibration workload wouldn't scale with
    // disk contention. So: a genuine slowdown (tree grew 10x, matcher gone
    // quadratic) is slow on EVERY pass, a load spike rarely spans two — scan
    // once, and only if that pass blew the ceiling scan again and judge the
    // faster of the two. Findings come from the first pass; they are
    // deterministic and do not depend on timing.
    const first = await runScan()
    let scanMs = first.scanMs
    if (scanMs >= MAX_SCAN_MS) scanMs = Math.min(scanMs, (await runScan()).scanMs)
    const { files, missing, obsoleteAllowlistEntries, seenAllowlistEntries, serverModules } = first

    // Detect allowlist entries that no longer exist on disk
    const removedFromDisk = [...ALLOWLIST].filter((p) => !seenAllowlistEntries.has(p))

    const messages: string[] = []
    if (missing.length > 0) {
      messages.push(
        `These server-action files need a gate() or withRateLimit() call (or add to ALLOWLIST with justification):\n  ${missing.join('\n  ')}`,
      )
    }
    if (obsoleteAllowlistEntries.length > 0) {
      messages.push(
        `These files have gates now — REMOVE them from ALLOWLIST:\n  ${obsoleteAllowlistEntries.join('\n  ')}`,
      )
    }
    if (removedFromDisk.length > 0) {
      messages.push(
        `These ALLOWLIST entries no longer exist on disk — REMOVE them:\n  ${removedFromDisk.join('\n  ')}`,
      )
    }

    expect(messages, messages.join('\n\n')).toEqual([])

    // Anti-blindness: assert the scan actually opened a corpus. A broken glob or
    // a directive matcher that stops matching produces an empty scan set, zero
    // findings, and a green run indistinguishable from a clean repo.
    expect(
      serverModules,
      `Only ${serverModules} 'use server' modules found (floor ${MIN_SERVER_MODULES}). ` +
        `Either the glob in SCAN_ROOTS or hasUseServerDirective stopped seeing files — ` +
        `a green run here would be meaningless.`,
    ).toBeGreaterThanOrEqual(MIN_SERVER_MODULES)

    // Soft ceiling, asserted last so real violations report first. This is the
    // companion to SCAN_TIMEOUT_MS: if the scan ever genuinely slows down, this
    // names the duration and the corpus size instead of leaving a bare
    // "timed out in 60000ms" to be re-diagnosed from scratch.
    expect(
      scanMs,
      `The scan took ${scanMs}ms for ${serverModules} 'use server' modules out of ` +
        `${files.length} globbed files (soft ceiling ${MAX_SCAN_MS}ms on the faster of up to two passes, ~548ms when measured ` +
        `standalone on 2026-09-16). Either the source tree grew a lot or the scan itself got ` +
        `slower — raise MAX_SCAN_MS deliberately, don't just bump SCAN_TIMEOUT_MS.`,
    ).toBeLessThan(MAX_SCAN_MS)
  }, SCAN_TIMEOUT_MS)
})
