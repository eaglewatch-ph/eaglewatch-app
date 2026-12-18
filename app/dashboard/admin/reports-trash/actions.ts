// app/dashboard/admin/reports-trash/actions.ts
'use server'

import { oneStoreDbMessage } from '@/lib/soundoff/one-store-per-day'
import { revalidatePath } from 'next/cache'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { requireSuperAdminAction, requireSectionEdit } from '@/lib/admin-rbac/require'
import { requireSAScope } from '@/lib/dtr-scope'
import { gate } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS, resolveAuditContext } from '@/lib/audit-log'
import { softDeletePatch, restorePatch, PURGE_CHUNK, chunk } from '@/lib/reports/soft-delete'
import { updateUirsOneStatementEach } from '@/lib/uir/bulk'
import { extractPhotoPaths, PHOTOS_BUCKET } from '@/lib/storage/photo-paths'
import { isAdminRole } from '@/lib/roles'
import { activeRoles } from '@/lib/auth'
import { isOneDayOffViolation } from '@/lib/soundoff/day-off-rule'
import { isStaffRoles } from '@/lib/soundoff/staff-write-access'
import { loadWriteIdentity } from '@/lib/soundoff/delete-passes'
import {
  trashGuardSoundoffLocked, runGuardTrashPass, restoreGuardSoundoffLocked, wasMovedByActor, emptySkippedBy, WRITE_ROW_COLUMNS,
  LOCKED_WRITE_BUSY, OWN_RECORD_LOCKED_MESSAGE, BULK_TIME_BUDGET_MS, type LiveRow, type SkippedBy,
} from '@/lib/soundoff/locked-write'
import { isDuplicateVisit } from '@/lib/supabase/idempotency'
import { failedText } from '@/lib/ui/failure-text'
import { ownSubmittedChangeMessage, parseSoundoffGuardError, settledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import { INSPECTION_LIST_PATH, canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import {
  findSubmittedWindow, loadSubmittedWindows, SUBMITTED_WINDOW_UNKNOWN, findSubmittedWindowOnDay,
} from '@/lib/sa-payroll/submitted-window'
import { phtDateOf } from '@/lib/datetime/pht'
import { adminTrashSoundoffs } from '@/lib/sa-payroll/corrections/admin-trash'
import { ownTrashSoundoffs } from '@/lib/sa-payroll/corrections/own-trash'
import { loadOwnEmployeeIds, OWN_LOOKUP_ERROR } from '@/lib/sa-payroll/own-employees'

class StaffGatesDenied extends Error {}

// `notProcessed`: a guard sound-off Restore that ran out of its time budget (rows never started).
type Result = { ok: true; count: number; notProcessed?: number } | { ok: false; error: string }

const UIR_BASE = '/dashboard/reports/securityassistant/uir'
const CI_BASE = '/dashboard/reports/securityassistant/critical-incident'
const TRASH = '/dashboard/admin/reports-trash'
const MAX_BULK = 200

// Per-table config so soft/restore/purge share one implementation.
// Note: UIR only has `photo_urls` (array). There is no singular `photo_url`
// column on guard_uirs — confirmed by grepping insert/select sites.
const TABLES = {
  uir: {
    table: 'guard_uirs',
    mediaCols: ['photo_urls'] as const,
    audit: AUDIT_ACTIONS.uir,
    resourceType: 'guard_uir',
    revalidate: [UIR_BASE, `${UIR_BASE}/approved`, TRASH],
  },
  ci: {
    table: 'sa_critical_incidents',
    mediaCols: ['photo_urls', 'video_urls', 'cctv_form_url'] as const,
    audit: AUDIT_ACTIONS.critical_incident,
    resourceType: 'sa_critical_incident',
    revalidate: [CI_BASE, TRASH],
  },
  soundoff: {
    table: 'sa_soundoffs',
    mediaCols: ['photo_url'] as const,
    audit: AUDIT_ACTIONS.sa_soundoff,
    resourceType: 'sa_soundoff',
    revalidate: ['/dashboard/reports/securityassistant/soundoff', TRASH],
  },
  // Guard-side sound-offs (PR C). Unlike sa_soundoffs, guard_soundoffs is the
  // source of truth for dtr_entries — restore/purge fire the DTR re-derivation
  // trigger (a soft-delete already healed the cell; purge is a derivation no-op;
  // restore rebuilds it). Owner column is submitted_by, like the other owned kinds.
  guard_soundoff: {
    table: 'guard_soundoffs',
    mediaCols: ['photo_url'] as const,
    audit: AUDIT_ACTIONS.soundoff,
    resourceType: 'guard_soundoffs',
    revalidate: ['/dashboard/reports/guard/soundoff', TRASH],
  },
  inspection: {
    table: 'sa_inspections_sp',
    mediaCols: ['photo_url'] as const,
    audit: AUDIT_ACTIONS.sa_inspection,
    resourceType: 'sa_inspection',
    revalidate: [INSPECTION_LIST_PATH.mcdo, TRASH],
  },
  inspection_ps_sp: {
    table: 'sa_inspections_planet_sports_sp',
    mediaCols: ['photo_url'] as const,
    audit: AUDIT_ACTIONS.sa_inspection_ps_sp,
    resourceType: 'sa_inspection_ps_sp',
    revalidate: [INSPECTION_LIST_PATH.planet_sports, TRASH],
  },
  inspection_det: {
    table: 'sa_inspections_det',
    mediaCols: ['photo_url'] as const,
    audit: AUDIT_ACTIONS.sa_inspection_det,
    resourceType: 'sa_inspection_det',
    revalidate: ['/dashboard/reports/securityassistant/inspection/det', TRASH],
  },
  inspection_ps_det: {
    table: 'sa_inspections_planet_sports_det',
    mediaCols: ['photo_url'] as const,
    audit: AUDIT_ACTIONS.sa_inspection_ps_det,
    resourceType: 'sa_inspection_ps_det',
    revalidate: [INSPECTION_LIST_PATH.planet_sports_det, TRASH],
  },
} as const

type Kind = keyof typeof TABLES
type OwnedKind = Extract<Kind, 'soundoff' | 'guard_soundoff' | 'inspection' | 'inspection_ps_sp' | 'inspection_det' | 'inspection_ps_det'>

// The four SA inspection kinds whose detail pages and delete are closed to a
// supervisor who is not an SA: McDonald's SP, Planet Sports SP, Planet Sports DET
// and the generic Other-Detachments DET.
// Inspection kinds whose rows are credited to an SA's payroll: a NON-admin may not trash one inside a submitted / approved / decided period.
const PAYROLL_INSPECTION_KINDS: ReadonlySet<Kind> = new Set<Kind>(['inspection', 'inspection_ps_sp', 'inspection_det', 'inspection_ps_det'])
const SA_ONLY_INSPECTION_KINDS: ReadonlySet<Kind> = new Set<Kind>(['inspection', 'inspection_ps_sp', 'inspection_det', 'inspection_ps_det'])

async function setDeleted(kind: Kind, ids: string[], restore: boolean): Promise<Result> {
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { ok: false, error: gate.error }
  if (ids.length === 0) return { ok: true, count: 0 }
  if (ids.length > MAX_BULK) return { ok: false, error: `Too many selected (max ${MAX_BULK}).` }
  if (!hasAdminClient()) return { ok: false, error: 'Service role not configured.' }

  const cfg = TABLES[kind]
  const admin = createAdminClient()
  const patch = restore ? restorePatch() : softDeletePatch(gate.userId, new Date().toISOString())

  let count = 0
  // One place that records what was written: the success path AND a stop part-way (chunks already restored / trashed are real
  // writes and must never go unaudited) [F7].
  // `doneIds` = the ids actually written (the UIR path writes in sorted waves, so a stop part-way is NOT a prefix of `ids`).
  // A guard sound-off Restore is audited by its RPC, in the restore's own transaction (R6-B4): a lost response cannot leave it unaudited.
  const auditedByRpc = kind === 'guard_soundoff' && restore
  const record = async (doneIds: string[], partial: boolean) => {
    if (!auditedByRpc) await logAuditEvent({
      action: restore ? cfg.audit.restore : cfg.audit.soft_delete,
      resourceType: cfg.resourceType,
      metadata: { count: doneIds.length, ids: doneIds.slice(0, MAX_BULK), ...(partial ? { partial: true } : {}) },
    }).catch(() => {})
    for (const p of cfg.revalidate) revalidatePath(p)
  }
  // guard_uirs (deleted_at is a watched column of the McDo sync): ONE id per statement, ascending, waves of 8 (McDo lock order plan, R-h(2)).
  // Every other kind keeps the chunked multi-row UPDATE below.
  if (kind === 'uir') {
    const written = await updateUirsOneStatementEach(ids, async (id) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (admin as any).from(cfg.table).update(patch).eq('id', id) as { error?: { code?: string } | null }
      return { value: true, error: error ?? null }
    })
    const doneIds = written.done.map((d) => d.id)
    count = doneIds.length
    if (written.error !== null) {
      if (count > 0) await record(doneIds, true)
      const stopped = count ? `${restore ? 'Restored' : 'Moved to Trash'} ${count}, then stopped: ` : ''
      console.error('[reports-trash] write failed', { kind, restore, code: typeof written.error.code === 'string' ? written.error.code : null })
      return { ok: false, error: `${stopped}${failedText(restore ? 'Restore' : 'Delete')}` }
    }
    await record(doneIds, false)
    return { ok: true, count }
  }
  // The failure copy of a write that stopped part-way (the chunked UPDATE and the locked guard sound-off Restore share it).
  const stoppedText = () => (count ? `${restore ? 'Restored' : 'Moved to Trash'} ${count}, then stopped: ` : '')
  const writeFailure = (error: { code?: string; message?: string } | null | undefined): Result => {
    const stopped = stoppedText()
    // Restoring a day-off onto a Manila day that already has an active one
    // is refused by the one-day-off index (lib/soundoff/day-off-rule.ts).
    if (isOneDayOffViolation(error)) {
      return {
        ok: false,
        error: `${stopped}a day-off in this batch falls on a day that already has an active day-off (Manila time). Restore or delete the other one first, or leave this one in Trash.`,
      }
    }
    // Restoring an inspection (det #2327, SP #2429) onto a live visit of the same SA, site/store, date and times is refused by the visit index.
    // One multi-row UPDATE per chunk, so two trashed twins in one batch fail together. Nothing is auto-trashed: the admin decides.
    if (isDuplicateVisit(error)) {
      return {
        ok: false,
        error: `${stopped}a visit in this batch duplicates one that is already live or another one in this batch; restore them one at a time, or leave this in Trash.`,
      }
    }
    // The settled-period freeze (migration 20261020100001): the row's day is in a submitted payroll period.
    const guard = parseSoundoffGuardError(error)
    if (guard?.kind === 'settled') return { ok: false, error: `${stopped}${settledPeriodMessage(guard.periodCode)}` }
    // Never the exception text (rule S / h34): fixed copy; the SQLSTATE rides a constant log line only.
    console.error('[reports-trash] write failed', { kind, restore, code: typeof error?.code === 'string' ? error.code : null })
    return { ok: false, error: `${stopped}${failedText(restore ? 'Restore' : 'Delete')}` }
  }

  // Guard sound-offs restore ONE row per call under the guard's own lock (restore_guard_soundoff_locked): the restore re-derives the
  // guard's DTR cell and can change what a concurrent delete / edit of the same guard judged. Guards ascending, then NEWEST first (#187: a trashed Start + End pair comes back End first,
  // so the Start meets its own End, not a later End with a pending report; the reverse of the oldest-first Trash order).
  if (kind === 'guard_soundoff' && restore) {
    const rows: { id: string; guard_id: string; submitted_at: string }[] = []
    for (const c of chunk(ids, PURGE_CHUNK)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (admin as any).from(cfg.table).select('id, guard_id, submitted_at').in('id', c)
      if (error) return { ok: false, error: failedText('Restore') }
      rows.push(...((data ?? []) as { id: string; guard_id: string; submitted_at: string }[]))
    }
    rows.sort((a, b) => (a.guard_id < b.guard_id ? -1 : a.guard_id > b.guard_id ? 1 : a.submitted_at < b.submitted_at ? 1 : a.submitted_at > b.submitted_at ? -1 : a.id < b.id ? -1 : 1))
    const restored: string[] = []
    // The request's ip / user agent, resolved once: the audit row is written inside the restore transaction (R7-B7).
    const { ip, userAgent } = await resolveAuditContext()
    // The same 40 s budget as the Trash pass (the action runs under a 60 s limit): nothing new starts after it, the rest is reported.
    const started = Date.now()
    let notProcessed = 0
    for (const [i, r] of rows.entries()) {
      if (Date.now() - started >= BULK_TIME_BUDGET_MS) { notProcessed = rows.length - i; break }
      const out = await restoreGuardSoundoffLocked(admin, gate.userId, r.id, { ip, userAgent })
      if (out.kind === 'restored') { restored.push(r.id); count = restored.length; continue }
      if (out.kind === 'gone') continue // already restored (or purged) meanwhile: nothing to do
      // `record` only revalidates for this kind, and always on a stop (a restore whose response was lost has left the lists stale).
      await record(restored, count > 0)
      if (out.kind === 'busy') return { ok: false, error: `${stoppedText()}${LOCKED_WRITE_BUSY}` }
      // #170: an End (or the Start of one) on the actor's own record stays where it is, for every role; nothing is retried.
      if (out.kind === 'own-record-locked') return { ok: false, error: `${stoppedText()}${OWN_RECORD_LOCKED_MESSAGE}` }
      // #187: a later End of this guard has a report waiting for review; bringing this one back would re-anchor it. Fixed copy, nothing is retried.
      if (out.kind === 'report-pending') return { ok: false, error: `${stoppedText()}a later End of Duty of this guard has a report waiting for review. Decide that report first, then restore.` }
      if (out.kind === 'one-store') {
        // #2573: the database's one-store refusal; EWS01 = a clash (fixed sentence), the other two tokens = an unsafe-to-judge save (retry text)
        const clash = (out.error as { code?: string } | null)?.code === 'EWS01'
        return { ok: false, error: `${stoppedText()}${clash ? 'a sound-off in this batch would put the guard at two stores on one day (Manila time). Correct or delete the other sound-off first, or leave this one in Trash.' : oneStoreDbMessage(out.error)}` }
      }
      return writeFailure(out.error as { code?: string; message?: string } | null)
    }
    await record(restored, notProcessed > 0)
    return { ok: true, count, ...(notProcessed > 0 ? { notProcessed } : {}) }
  }
  for (const c of chunk(ids, PURGE_CHUNK)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any).from(cfg.table).update(patch).in('id', c)
    if (error) {
      if (count > 0) await record(ids.slice(0, count), true)
      return writeFailure(error)
    }
    count += c.length
  }

  await record(ids.slice(0, count), false)
  return { ok: true, count }
}

async function purge(kind: Kind, ids: string[]): Promise<Result> {
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { ok: false, error: gate.error }
  if (ids.length === 0) return { ok: true, count: 0 }
  if (ids.length > MAX_BULK) return { ok: false, error: `Too many selected (max ${MAX_BULK}).` }
  if (!hasAdminClient()) return { ok: false, error: 'Service role not configured.' }

  const cfg = TABLES[kind]
  const admin = createAdminClient()

  // Hard delete in chunks. Scope to already-trashed rows (deleted_at IS NOT
  // NULL) so a purge can never hard-delete a live row, regardless of caller —
  // purge operates on Trash only. The media columns come back from the DELETE
  // itself (RETURNING), so the storage cleanup and the count cover exactly the
  // rows this statement removed: a separate read before it would also take a
  // report restored meanwhile (a stale Trash tab) and wipe its live photos (#2853).
  const mediaSelect = ['id', ...cfg.mediaCols].join(', ')
  const deleted: Record<string, unknown>[] = []
  // One tail for the success path AND a stop part-way: rows an earlier chunk already hard-deleted are gone for good, so their media, the audit
  // row and the Trash revalidate must still happen (#2892).
  const finish = async (partial: boolean) => {
    // Best-effort storage cleanup (never fail the purge on a storage hiccup).
    const paths = extractPhotoPaths(
      deleted.flatMap((r) => cfg.mediaCols.map((col) => r[col] as string | string[] | null)),
    )
    // supabase-js resolves { error } instead of throwing, and a throw is unconfirmed too (h19): both count as failed. storage-js answers one entry
    // per object it actually deleted, so a path missing from `data` was already gone (absent), not a failure.
    let removed = 0
    let failed = 0
    let absent = 0
    for (const c of chunk(paths, 100)) {
      try {
        const { data, error } = await admin.storage.from(PHOTOS_BUCKET).remove(c)
        if (error) { failed += c.length; continue }
        const gone = Array.isArray(data) ? Math.min(data.length, c.length) : 0
        removed += gone
        absent += c.length - gone
      } catch { failed += c.length }
    }

    await logAuditEvent({
      action: cfg.audit.purge,
      resourceType: cfg.resourceType,
      metadata: { count: deleted.length, ids: deleted.map((r) => r.id as string).slice(0, MAX_BULK), media_removed: removed, media_failed: failed, media_absent: absent, ...(partial ? { partial: true } : {}) },
    }).catch(() => {})

    for (const p of cfg.revalidate) revalidatePath(p)
  }
  for (const c of chunk(ids, PURGE_CHUNK)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).from(cfg.table).delete().not('deleted_at', 'is', null).in('id', c).select(mediaSelect)
    if (error) {
      if (deleted.length > 0) await finish(true)
      // Never the exception text (rule S / h34): fixed copy; the SQLSTATE rides a constant log line only.
      console.error('[reports-trash] purge failed', { kind, code: typeof error.code === 'string' ? error.code : null })
      const stopped = deleted.length > 0 ? `Deleted ${deleted.length} permanently, then stopped: ` : ''
      return { ok: false, error: `${stopped}${failedText('Delete')}` }
    }
    deleted.push(...((data ?? []) as Record<string, unknown>[]))
  }

  await finish(false)
  return { ok: true, count: deleted.length }
}

// Why rows of a guard sound-off bulk Trash were skipped (the toast spells these out); `skipped` stays the total.
type OwnedResult =
  | { ok: true; count: number; skipped: number; skippedBy?: SkippedBy; notProcessed?: number }
  | { ok: false; error: string; code?: 'payroll_submitted' | 'payroll_unknown' | 'trash_failed' | 'would_break_duty'; periods?: string[]; kinds?: string[] }

// Soft-delete for types whose Delete is gated admin-OR-owner (sound-offs,
// inspections). Admins delete any row; non-admins only rows they filed.
// Restore + Purge of these rows remain super-admin-only (see setDeleted/purge).
async function softDeleteOwned(kind: OwnedKind, ids: string[]): Promise<OwnedResult> {
  if (ids.length === 0) return { ok: true, count: 0, skipped: 0 }
  if (ids.length > MAX_BULK) return { ok: false, error: `Too many selected (max ${MAX_BULK}).` }
  if (!hasAdminClient()) return { ok: false, error: 'Service role not configured.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not signed in.' }
  // roles + status through activeRoles: a deactivated admin must not unlock the service-role soft delete.
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  // A non-active (or unreadable) profile does nothing here, not even delete its own rows.
  if (profile?.status !== 'active') return { ok: false, error: 'Not allowed.' }
  const callerRoles = activeRoles(profile)
  const isAdmin = isAdminRole(callerRoles)

  // Guard sound-offs: every row (admin, own report, own-site) is judged and moved ONE AT A TIME under the guard's lock.
  if (kind === 'guard_soundoff') {
    return trashGuardSoundoffs({ ids, supabase, admin: createAdminClient(), userId: user.id, callerRoles, isAdmin })
  }

  // Owner decision 2026-10-06: McDonald's / Planet Sports / Other-Detachments
  // inspections (single-post and detachment kinds) are deletable only by the
  // admin tier or an SA. Keyed on canOpenSoundoffInspection, never on "not
  // supervisor": every real SA also carries `supervisor`. The sound-off kinds
  // are unchanged.
  if (SA_ONLY_INSPECTION_KINDS.has(kind) && !canOpenSoundoffInspection(callerRoles)) {
    return { ok: false, error: 'Not allowed.' }
  }

  const cfg = TABLES[kind]
  const admin = createAdminClient()

  // Sound-offs also need sa_id + submitted_at for the submitted-payroll check.
  const cols = kind === 'soundoff' ? 'id, submitted_by, sa_id, submitted_at'
    : PAYROLL_INSPECTION_KINDS.has(kind) ? 'id, submitted_by, sa_id, submitted_at, visit_date, time_spent_mins'
    : 'id, submitted_by'
  const ownerById = new Map<string, string | null>()
  const rowById = new Map<string, { sa_id: string; submitted_at: string }>()
  const inspRowById = new Map<string, { sa_id: string | null; submitted_at: string | null; visit_date: string | null; time_spent_mins: number | null }>()
  for (const c of chunk(ids, PURGE_CHUNK)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error: readError } = await (admin as any).from(cfg.table).select(cols).in('id', c)
    // The submitted-payroll check needs these rows (admins too, since FU-2): an unreadable row set must
    // refuse, never read as "nothing to check".
    if (readError && (kind === 'soundoff' || (!isAdmin && PAYROLL_INSPECTION_KINDS.has(kind)))) return { ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' }
    for (const r of (data ?? []) as { id: string; submitted_by: string | null; sa_id?: string; submitted_at?: string; visit_date?: string | null; time_spent_mins?: number | null }[]) {
      ownerById.set(r.id, r.submitted_by ?? null)
      if (kind === 'soundoff' && r.sa_id && r.submitted_at) rowById.set(r.id, { sa_id: r.sa_id, submitted_at: r.submitted_at })
      if (PAYROLL_INSPECTION_KINDS.has(kind)) inspRowById.set(r.id, { sa_id: r.sa_id ?? null, submitted_at: r.submitted_at ?? null, visit_date: r.visit_date ?? null, time_spent_mins: r.time_spent_mins ?? null })
    }
  }

  const isOwn = (id: string) => ownerById.get(id) === user.id
  const allowed = ids.filter((id) => ownerById.has(id) && (isAdmin || isOwn(id)))
  const skipped = ids.length - allowed.length
  if (allowed.length === 0) return { ok: true, count: 0, skipped }

  // SA payroll. An ADMIN trashes an SA sound-off through the guarded RPC (FU-2): it refuses a settled
  // (submitted or decided) payroll period for admins too, under the per-SA lock. The RPC also refuses an admin
  // acting on their OWN record, so those rows (and every non-admin's) follow the SA's own rule instead (spec
  // PR 1): refused inside a payroll period they already submitted. All-or-nothing as far as the read-only pre-pass can
  // see — a Trash that touches a submitted period changes nothing and says which period. It is NOT race-free: the pre-pass
  // holds no lock, so a submit landing after it can still stop the run part-way (each SA's RPC re-checks under its own
  // per-SA lock); rows already moved stay in Trash and the refusal reports how many. Both fail CLOSED: a row without sa_id/submitted_at,
  // or a failed window / own-record read, refuses.
  const adminRows: { id: string; sa_id: string; submitted_at: string }[] = []
  let selfIds = allowed
  if (kind === 'soundoff') {
    let ownIds: Set<string> | null = null
    if (isAdmin) {
      const own = await loadOwnEmployeeIds(admin, user.id)
      if (!own.ok) return { ok: false, error: OWN_LOOKUP_ERROR, code: 'trash_failed' }
      ownIds = own.ids
    }
    selfIds = []
    for (const id of allowed) {
      const row = rowById.get(id)
      if (!row) return { ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' }
      if (ownIds && !ownIds.has(row.sa_id)) adminRows.push({ id, ...row })
      else selfIds.push(id)
    }
    if (selfIds.length > 0) {
      const rows = selfIds.map((id) => rowById.get(id)!)
      const sub = await loadSubmittedWindows(admin, rows.map((r) => r.sa_id))
      if (!sub.ok) return { ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' }
      const hit = rows.map((r) => findSubmittedWindow(r, sub.windows)).find(Boolean)
      // Own rows only (every non-admin's, and an admin's own): the SA's copy tells them to withdraw their submission.
      if (hit) return { ok: false, error: ownSubmittedChangeMessage(hit.periodCode ?? `${hit.startDate} – ${hit.endDate}`), code: 'payroll_submitted' }
    }
  }

  // Inspections credited to SA payroll (Detachment + Store kinds). A NON-admin may not trash one inside a settled (submitted OR decided) payroll
  // period: that would drop credited hours from a locked or approved period. The credited day is visit_date for a dated row, the PHT date of
  // submitted_at for a legacy SP row (its START: submitted_at minus time_spent_mins, 60 when missing, as the ledger credits it), and none for an undated det row (never credited, so deleting it changes no hours).
  // All-or-nothing; a failed read refuses. Stricter than the edit lock on purpose (a denied DMC also blocks). Admins are exempt.
  if (!isAdmin && PAYROLL_INSPECTION_KINDS.has(kind)) {
    const isDet = kind === 'inspection_det' || kind === 'inspection_ps_det'
    const dayRows: { sa_id: string; day: string }[] = []
    for (const id of allowed) {
      const r = inspRowById.get(id)
      if (!r) return { ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' }
      const day = r.visit_date ?? (isDet || !r.submitted_at ? null : phtDateOf(new Date(Date.parse(r.submitted_at) - Math.max(0, r.time_spent_mins ?? 60) * 60_000).toISOString()))
      if (day && r.sa_id) dayRows.push({ sa_id: r.sa_id, day })
    }
    if (dayRows.length > 0) {
      const sub = await loadSubmittedWindows(admin, dayRows.map((r) => r.sa_id))
      if (!sub.ok) return { ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' }
      const hit = dayRows.map((r) => findSubmittedWindowOnDay(r, sub.windows)).find(Boolean)
      if (hit) return { ok: false, error: ownSubmittedChangeMessage(hit.periodCode ?? `${hit.startDate} – ${hit.endDate}`), code: 'payroll_submitted' }
    }
  }

  let count = 0
  let guardedIds: string[] = []
  // A run that stopped part-way still moved rows: audit what REALLY moved and refresh the lists before answering.
  const settlePartial = async (moved: string[]) => {
    if (moved.length === 0) return
    await logAuditEvent({
      action: cfg.audit.soft_delete,
      resourceType: cfg.resourceType,
      metadata: { count: moved.length, ids: moved.slice(0, MAX_BULK), skipped, guarded: guardedIds.length, partial: true },
    }).catch(() => {})
    for (const p of cfg.revalidate) revalidatePath(p)
  }
  if (adminRows.length > 0) {
    const res = await adminTrashSoundoffs(admin, user.id, adminRows)
    if (!res.ok) {
      guardedIds = res.movedIds
      await settlePartial(res.movedIds)
      return { ok: false, error: res.error, code: res.code, ...(res.periods ? { periods: res.periods } : {}) }
    }
    guardedIds = res.movedIds
    count += res.count
  }

  // The actor's OWN sound-offs (an SA, or an admin who is the SA) go through the locked guarded RPC too: the duty engine refuses a Trash that
  // would leave a duty incomplete, the Manila-period rule and the fingerprint are checked under the per-SA lock, and the move is all-or-nothing
  // per SA (trash_own_sa_soundoffs_guarded). No session-client or plain service-role UPDATE of sa_soundoffs remains on this path.
  if (kind === 'soundoff' && selfIds.length > 0) {
    const res = await ownTrashSoundoffs(admin, user.id, selfIds.map((id) => ({ id, ...rowById.get(id)! })))
    if (!res.ok) {
      guardedIds = [...guardedIds, ...res.movedIds]
      await settlePartial(guardedIds)
      return { ok: false, error: res.error, code: res.code, ...(res.periods ? { periods: res.periods } : {}), ...(res.kinds ? { kinds: res.kinds } : {}) }
    }
    guardedIds = [...guardedIds, ...res.movedIds]
    count += res.count
    selfIds = []
  }

  // A NON-admin's own inspections (credited to payroll) move through the locked RPC: the settled-period check above is only the friendly
  // pre-check; the RPC re-checks under the per-SA payroll lock (the same one Submit takes) and moves the rows in one statement, so a Trash
  // cannot race the SA's own Submit (the plain service-role UPDATE below holds no lock and the det guard exempts service_role).
  if (!isAdmin && PAYROLL_INSPECTION_KINDS.has(kind) && selfIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: reply, error: rpcError } = await (admin as any).rpc('trash_own_sa_inspections_guarded', { p_actor: user.id, p_table: cfg.table, p_ids: selfIds })
    if (rpcError || !reply || typeof reply !== 'object') {
      console.error('[reports-trash] guarded inspection trash failed', { kind, error: rpcError })
      return { ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' }
    }
    const r = reply as { status?: string; count?: number; periods?: unknown }
    if (r.status === 'submitted_window') {
      const periods = Array.isArray(r.periods) ? r.periods.filter((p): p is string => typeof p === 'string') : []
      return { ok: false, error: ownSubmittedChangeMessage(periods.length > 0 ? periods.join(', ') : null), code: 'payroll_submitted' }
    }
    if (r.status !== 'trashed' || typeof r.count !== 'number') return { ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' }
    count += r.count
    selfIds = []
  }

  const patch = softDeletePatch(user.id, new Date().toISOString())
  const plainIds: string[] = []
  for (const c of chunk(selfIds, PURGE_CHUNK)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: updated, error } = await (admin as any).from(cfg.table).update(patch).in('id', c).is('deleted_at', null).select('id')
    if (error) {
      console.error('[reports-trash] soft-delete update failed', { kind, error })
      await settlePartial([...guardedIds, ...plainIds])
      return { ok: false, error: "Couldn't move every sound-off to Trash — reload the page and check before trying again.", code: 'trash_failed' }
    }
    for (const r of (updated ?? []) as { id: string }[]) plainIds.push(r.id)
    count += (updated ?? []).length
  }

  await logAuditEvent({
    action: cfg.audit.soft_delete,
    resourceType: cfg.resourceType,
    metadata: { count, ids: allowed.slice(0, MAX_BULK), skipped, ...(adminRows.length > 0 ? { guarded: adminRows.length } : {}) },
  }).catch(() => {})

  for (const p of cfg.revalidate) revalidatePath(p)
  return { ok: true, count, skipped }
}

const GUARD_TRASH_FAILED = "Couldn't move every sound-off to Trash — reload the page and check before trying again."

// Guard sound-offs: every selected row (an admin's, the caller's own report, an SA / supervisor's own-site row) goes through the SAME
// locked delete as the History Delete (lib/soundoff/locked-write trashGuardSoundoffLocked): right, period lock (non-admins) and the
// neighbour / served check judged from one read of the guard's neighbourhood, then committed under the guard's lock; one row per call, each
// judged on the state the previous deletion left. Guards run up to 4 at a time (their locks are independent), the rows of one guard in
// order; nothing new starts after 40 s (the action runs under a 60 s limit) and the rest is reported as `notProcessed`.
// Behaviour change (intended, invariant 8): a guard's own bulk Trash refuses rows in a closed period / with an unserved neighbour, like
// the single-row Delete.
async function trashGuardSoundoffs(a: {
  ids: string[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any
  userId: string
  callerRoles: string[]
  isAdmin: boolean
}): Promise<OwnedResult> {
  const { ids, supabase, admin, userId, callerRoles, isAdmin } = a
  const cfg = TABLES.guard_soundoff
  const skippedBy = emptySkippedBy()
  const total = () => Object.values(skippedBy).reduce((x, y) => x + y, 0)

  // The section gate narrows which ADMIN may write guard sound-offs (it passes everyone else through): before any read or write, like the
  // silent Delete of the same rows (deleteGuardSoundoffSilent). A non-admin's rights are judged per row below.
  if (isAdmin) {
    const section = await requireSectionEdit('reports-guard')
    if (!section.ok) return { ok: false, error: section.error }
  }

  const live: LiveRow[] = []
  for (const c of chunk(ids, PURGE_CHUNK)) {
    const { data, error } = await admin.from(cfg.table).select(WRITE_ROW_COLUMNS).in('id', c).is('deleted_at', null)
    // An unreadable row set must refuse, never read as "nothing to move".
    if (error) return { ok: false, error: GUARD_TRASH_FAILED, code: 'trash_failed' }
    live.push(...((data ?? []) as LiveRow[]))
  }
  // Not found, or already in Trash. For a non-admin an id with no established right and an id that is not live are ONE bucket, so the
  // answer is no oracle for a live / trashed id (the single-row paths give one fixed refusal for the same reason); 'gone' stays for an admin,
  // and for a row whose right was established and which then moved away.
  skippedBy[isAdmin ? 'gone' : 'noRight'] += ids.length - live.length

  // A row someone else filed (or staff filed for the guard) can only be the caller's through a site-derived right: only an active
  // SA / supervisor can hold one. The staff gates run ONCE per call, when any such row exists; a denial skips just those rows.
  const isOwn = (r: LiveRow) => r.submitted_by === userId && r.filed_on_behalf === false
  const staffCapable = !isAdmin && isStaffRoles(callerRoles)
  const foreign = live.filter((r) => !isAdmin && !isOwn(r))
  let candidates = live
  // The staff gates run at most once per call and their answer is shared: the rows classified as foreign up front AND a row that turns
  // out to hold the site-derived right only on the locked helper's re-judgment (an own-looking row whose on-behalf marker moved, R1-B5).
  let staffGates: Promise<boolean> | null = null
  const staffGatesOk = (): Promise<boolean> => (staffGates ??= (async () => {
    if (!staffCapable) return false
    const scope = await requireSAScope()
    if (scope.error || !scope.user) return false
    if (!(await requireSectionEdit('reports-guard')).ok) return false
    return (await gate('dtr_edit', `user:${userId}`, { userId, resourceType: 'guard_soundoff' })).allowed
  })())
  if (foreign.length > 0) {
    const gatesOk = await staffGatesOk()
    if (!gatesOk) {
      skippedBy.noRight += foreign.length
      const skip = new Set(foreign.map((r) => r.id))
      candidates = live.filter((r) => !skip.has(r.id))
    }
  }
  if (candidates.length === 0) return { ok: true, count: 0, skipped: total(), ...(total() > 0 ? { skippedBy } : {}) }

  const identity = await loadWriteIdentity(supabase, userId, true, callerRoles)
  // Role label and request hints for the audit row each delete writes in its own transaction (R1-B9), resolved once.
  const auditCtx = await resolveAuditContext()
  const audit = { role: auditCtx.actor.role ?? null, ip: auditCtx.ip, userAgent: auditCtx.userAgent }
  const pass = await runGuardTrashPass({
    rows: candidates,
    // A denial of the site-derived right's gates is a 'no-right' skip of that row, never a failure of the whole pass.
    trashOne: async (row) => {
      try {
        return await trashGuardSoundoffLocked({
          supabase, admin, identity, row, audit,
          authorize: async () => { if (!(await staffGatesOk())) throw new StaffGatesDenied() },
        })
      } catch (e) {
        if (e instanceof StaffGatesDenied) return { kind: 'refused', reason: 'no-right' }
        throw e
      }
    },
    recheck: (row) => wasMovedByActor(admin, row.id, userId),
  })
  for (const k of Object.keys(skippedBy) as (keyof SkippedBy)[]) skippedBy[k] += pass.skippedBy[k]

  // A run that stopped part-way still moved rows: audit what REALLY moved and refresh the lists before answering.
  const settle = async () => {
    if (pass.movedIds.length === 0) return
    // The soft_delete audit rows were written by the RPC, one per moved row, in each delete's own transaction (R1-B9): exactly what REALLY moved is audited, a partial stop included.
    for (const p of cfg.revalidate) revalidatePath(p)
  }
  if (pass.failed) {
    console.error('[reports-trash] guard sound-off Trash stopped on a write failure', { moved: pass.movedIds.length, uncertain: pass.uncertainIds.length })
    await settle()
    return { ok: false, error: GUARD_TRASH_FAILED, code: 'trash_failed' }
  }
  await settle()
  return {
    ok: true, count: pass.movedIds.length, skipped: total(),
    ...(total() > 0 ? { skippedBy } : {}),
    ...(pass.notProcessed > 0 ? { notProcessed: pass.notProcessed } : {}),
  }
}

// ---- Public actions (thin wrappers so call sites read clearly) ----
export async function softDeleteUirs(ids: string[]) { return setDeleted('uir', ids, false) }
export async function restoreUirs(ids: string[]) { return setDeleted('uir', ids, true) }
export async function purgeUirs(ids: string[]) { return purge('uir', ids) }

export async function softDeleteIncidents(ids: string[]) { return setDeleted('ci', ids, false) }
export async function restoreIncidents(ids: string[]) { return setDeleted('ci', ids, true) }
export async function purgeIncidents(ids: string[]) { return purge('ci', ids) }

export async function softDeleteSoundoffs(ids: string[]) { return softDeleteOwned('soundoff', ids) }
export async function restoreSoundoffs(ids: string[]) { return setDeleted('soundoff', ids, true) }
export async function purgeSoundoffs(ids: string[]) { return purge('soundoff', ids) }

export async function softDeleteGuardSoundoffs(ids: string[]) { return softDeleteOwned('guard_soundoff', ids) }
export async function restoreGuardSoundoffs(ids: string[]) { return setDeleted('guard_soundoff', ids, true) }
export async function purgeGuardSoundoffs(ids: string[]) { return purge('guard_soundoff', ids) }

export async function softDeleteInspections(ids: string[]) { return softDeleteOwned('inspection', ids) }
export async function restoreInspections(ids: string[]) { return setDeleted('inspection', ids, true) }
export async function purgeInspections(ids: string[]) { return purge('inspection', ids) }

export async function softDeleteInspectionsPsSp(ids: string[]) { return softDeleteOwned('inspection_ps_sp', ids) }
export async function restoreInspectionsPsSp(ids: string[]) { return setDeleted('inspection_ps_sp', ids, true) }
export async function purgeInspectionsPsSp(ids: string[]) { return purge('inspection_ps_sp', ids) }

export async function softDeleteInspectionsDet(ids: string[]) { return softDeleteOwned('inspection_det', ids) }
export async function restoreInspectionsDet(ids: string[]) { return setDeleted('inspection_det', ids, true) }
export async function purgeInspectionsDet(ids: string[]) { return purge('inspection_det', ids) }

export async function softDeleteInspectionsPsDet(ids: string[]) { return softDeleteOwned('inspection_ps_det', ids) }
export async function restoreInspectionsPsDet(ids: string[]) { return setDeleted('inspection_ps_det', ids, true) }
export async function purgeInspectionsPsDet(ids: string[]) { return purge('inspection_ps_det', ids) }
