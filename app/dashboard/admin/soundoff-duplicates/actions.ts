'use server'

import { oneStoreDbMessage } from '@/lib/soundoff/one-store-per-day'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { hasSuperAdminRole, activeRolesOf } from '@/lib/roles'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { QUICK_REPEAT_MAX_GAP_SECONDS } from '@/lib/soundoff/quick-repeats'
import { settledPeriodsForInstants, settledRefusal } from '@/lib/sa-payroll/corrections/settled-window'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE, parseSoundoffGuardError, settledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import { PURGE_CHUNK, chunk } from '@/lib/reports/soft-delete'
import { assertNotOwnRecord } from '@/lib/sa-payroll/corrections/gate'
import { prepareGuardedChange } from '@/lib/sa-payroll/corrections/guard-prepare'
import { commitGuardedRetag } from '@/lib/sa-payroll/corrections/guarded-writes'
import type { SoundoffRow } from '@/lib/sa-payroll/corrections/types'
import { UUID_RE } from '@/lib/uuid'
import { MAX_CORRECTION_HOURS, isSoundoffHoursInRange, SOUNDOFF_HOURS_ERROR } from '@/lib/soundoff/hours-range'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { withDeadlockRetry } from '@/lib/dar/db-error'
import { loadGuardStartEndRows, parseMicros } from '@/lib/soundoff/edit-lock'
import { editGuardSoundoffLocked, readLiveRow, retryOnConflict, LOCKED_WRITE_BUSY, OWN_RECORD_LOCKED_MESSAGE } from '@/lib/soundoff/locked-write'

// No revalidatePath here: the callers (DuplicatePairCard, QuickRepeatsBar)
// router.refresh() after a successful write, which re-renders the page AND the
// layouts (sidebar duplicates badge). A revalidatePath here would do the same
// from inside the action response, so keeping both would render this heavy page
// twice per click (CLAUDE.md, revalidatePath trap). The page is force-dynamic —
// no cache to purge.

/** Far above any real backlog (6 on 2026-09-28); bounds the request body. */
const MAX_BULK_IDS = 500

async function requireSuperAdmin(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }
  const { data: profile } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .maybeSingle<{ roles: string[] | null; status: string }>()
  if (!hasSuperAdminRole(activeRolesOf(profile))) {
    return { ok: false, error: 'Forbidden — Super Admin only' }
  }
  return { ok: true, userId: user.id }
}

/** The settled-period copy when a duplicate action's RPC raised sa_settled_window (it lost a race with a Submit), the "not copies" copy for
 *  sa_duplicate_not_interchangeable (the row is a real second duty), else the action's own fixed text. */
function rpcRefusal(error: unknown, fallback: string): string {
  const guard = parseSoundoffGuardError(error)
  if (guard?.kind === 'settled') return settledPeriodMessage(guard.periodCode)
  if (guard?.kind === 'not_interchangeable') return DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE
  return fallback
}

type SaPreRow = { id: string | null; sa_id: string | null; submitted_at: string | null; type: string | null; status: string | null; shift: string | null }

/**
 * Read-only pre-filter for the SA side, in two steps on ONE read of the named live rows. NOT race-free on its own (no lock): the RPCs
 * re-check under the per-SA lock. Fails closed (unreadable => SUBMITTED_WINDOW_UNKNOWN). Null = go ahead.
 *  1. Padded settled rule: a row in a settled (submitted or decided) payroll window refuses the whole action with the period copy
 *     (the RPCs raise sa_settled_window on a race, mapped by rpcRefusal).
 *  2. Duty engine: the deletion is judged as a `trash_many` hypothetical exactly like an own/admin Trash (prepareGuardedChange ->
 *     checkGuardedChange): if it would leave a Start open or an End with no Start (deleting the 16:00 Start of a second duty "as a
 *     duplicate" of the 08:00 one), the action is refused with fixed copy naming what it would break. The RPCs add the SQL
 *     interchangeability test under the lock (sa_duplicate_not_interchangeable / skipped_not_interchangeable_ids).
 */
async function saSettledPreRefusal(ids: string[]): Promise<string | null> {
  const admin = createAdminClient()
  const rows: SaPreRow[] = []
  for (const c of chunk(ids, PURGE_CHUNK)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error, status } = await Promise.resolve((admin as any).from('sa_soundoffs')
      .select('id, sa_id, submitted_at, type, status, shift').in('id', c).is('deleted_at', null))
    if (readFailed({ error, status })) return SUBMITTED_WINDOW_UNKNOWN
    rows.push(...((data ?? []) as typeof rows))
  }
  if (rows.some((r) => !r.sa_id || !r.submitted_at)) return SUBMITTED_WINDOW_UNKNOWN
  if (rows.length === 0) return null   // nothing live to protect: the RPC reports not_found itself
  const read = await readSaPeriods(admin)
  if (!read.ok) return SUBMITTED_WINDOW_UNKNOWN
  const bySa = new Map<string, string[]>()
  for (const r of rows) bySa.set(r.sa_id as string, [...(bySa.get(r.sa_id as string) ?? []), r.submitted_at as string])
  const codes = new Set<string>()
  for (const [saId, instants] of bySa) {
    const check = await settledPeriodsForInstants(admin, saId, instants, read.periods)
    if (!check.ok) return SUBMITTED_WINDOW_UNKNOWN
    check.codes.forEach((c) => codes.add(c))
  }
  if (codes.size > 0) return settledPeriodMessage([...codes].join(', '))

  // Step 2: every named row is one SA's (a duplicate group is), and complete enough for the engine; anything else fails closed.
  const saIds = new Set(rows.map((r) => r.sa_id))
  if (saIds.size !== 1) return SUBMITTED_WINDOW_UNKNOWN
  const named: SoundoffRow[] = []
  for (const r of rows) {
    if (!r.id || !r.sa_id || !r.submitted_at || !r.type || !r.status) return SUBMITTED_WINDOW_UNKNOWN
    named.push({ id: r.id, sa_id: r.sa_id, submitted_at: r.submitted_at, type: r.type as SoundoffRow['type'], status: r.status as SoundoffRow['status'], shift: (r.shift ?? null) as SoundoffRow['shift'], deleted_at: null })
  }
  const prepared = await prepareGuardedChange(admin, {
    saId: named[0].sa_id, change: { kind: 'trash_many', ids: named.map((r) => r.id) }, named, nowIso: new Date().toISOString(),
  })
  return prepared.ok ? null : prepared.error
}

// Targeted soft-delete used by the duplicate-review page. Only the super admin
// can hit this — the page itself also gates on that, but we re-check on the
// server so a leaked URL can't be abused.
//
// Runs soundoff_delete_duplicate_copy (migration 20260928180000): it locks the
// row's whole duplicate group and refuses to delete the LAST active copy, so
// two admins (or this and the bulk action) each deleting a different copy of
// the same pair can never leave none. Soft-delete (Trash pattern): restorable,
// photo preserved; for guard_soundoffs the re-derivation trigger heals the DTR
// cell on the deleted_at flip. Service role, so the resolver (a super admin,
// not the submitter) isn't blocked by the "submitter or admin" RLS policy.
// authz-ok: super-admin-only — hasSuperAdminRole is strictly stronger than the classification axis, which super_admin bypasses entirely
export async function resolveDuplicate(input: {
  source: 'guard' | 'sa'
  deleteId: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const auth = await requireSuperAdmin()
  if (!auth.ok) return auth
  if (input.source !== 'guard' && input.source !== 'sa') return { ok: false, error: 'Invalid source.' }
  if (!UUID_RE.test(input.deleteId)) return { ok: false, error: 'Sound-off not found' }
  if (!hasAdminClient()) return { ok: false, error: 'Service role not configured.' }

  if (input.source === 'sa') {
    const refusal = await saSettledPreRefusal([input.deleteId])
    if (refusal) return { ok: false, error: refusal }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await withDeadlockRetry(async () => await (createAdminClient() as any).rpc('soundoff_delete_duplicate_copy', {
    p_source: input.source,
    p_id: input.deleteId,
    p_actor: auth.userId,
  }), { label: 'soundoff-duplicate-delete-copy', deadlockOnly: true })
  if (error) return { ok: false, error: rpcRefusal(error, 'Could not delete this sound-off — nothing was changed. Try again.') }
  if (data === 'not_found') return { ok: false, error: 'Sound-off not found — it may already be deleted. Refresh the page.' }
  // #170: an End (or the Start of one) on the actor's own record, every role; nothing was deleted.
  if (data === 'own_record_locked') return { ok: false, error: OWN_RECORD_LOCKED_MESSAGE }
  if (data === 'last_copy') {
    return { ok: false, error: 'This is the only copy left — the other one was already deleted. Refresh the page.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.soundoff_duplicate.resolve,
    resourceType: input.source === 'guard' ? 'guard_soundoffs' : 'sa_soundoffs',
    resourceId: input.deleteId,
    metadata: { source: input.source },
  }).catch(() => {})

  return { ok: true }
}

// "Keep earliest, delete the rest" for a group of 3+ copies (guard Capulong
// 2026-05-22 had 7). soundoff_keep_earliest_delete_rest (migration
// 20260930150000) locks the whole group, refuses when `keepId` is no longer its
// earliest active copy, never deletes the keeper, and skips admin-edited rows.
// `deleteIds` is what the card showed, so a copy that arrived after the page
// loaded is left for a person.
// authz-ok: super-admin-only — hasSuperAdminRole is strictly stronger than the classification axis, which super_admin bypasses entirely
export async function keepEarliestDeleteRest(input: {
  source: 'guard' | 'sa'
  keepId: string
  deleteIds: string[]
}): Promise<
  | { ok: true; deletedIds: string[]; skippedEditedIds: string[]; skippedOtherIds: string[] }
  | { ok: false; error: string }
> {
  const auth = await requireSuperAdmin()
  if (!auth.ok) return auth
  if (input.source !== 'guard' && input.source !== 'sa') return { ok: false, error: 'Invalid source.' }
  const ids = Array.isArray(input.deleteIds) ? [...new Set(input.deleteIds)].filter((id) => id !== input.keepId) : []
  if (!UUID_RE.test(input.keepId) || ids.length > MAX_BULK_IDS || !ids.every((id) => UUID_RE.test(id))) {
    return { ok: false, error: 'Invalid selection — refresh the page and try again.' }
  }
  if (ids.length === 0) return { ok: false, error: 'Nothing to delete.' }
  if (!hasAdminClient()) return { ok: false, error: 'Service role not configured.' }

  if (input.source === 'sa') {
    const refusal = await saSettledPreRefusal(ids)
    if (refusal) return { ok: false, error: refusal }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await withDeadlockRetry(async () => await (createAdminClient() as any).rpc('soundoff_keep_earliest_delete_rest', {
    p_source: input.source,
    p_keep_id: input.keepId,
    p_delete_ids: ids,
    p_actor: auth.userId,
  }), { label: 'soundoff-duplicate-keep-earliest', deadlockOnly: true })
  if (error) return { ok: false, error: rpcRefusal(error, 'Could not delete the copies — nothing was changed. Try again.') }
  const res = (data ?? {}) as { status?: string; deleted_ids?: string[]; skipped_edited_ids?: string[] }
  if (res.status === 'not_found') {
    return { ok: false, error: 'The earliest copy is no longer active — nothing was deleted. Refresh the page.' }
  }
  // #170: one of the copies is an End (or the Start of one) on the actor's own record; the whole group is refused, nothing was deleted.
  if (res.status === 'own_record_locked') return { ok: false, error: OWN_RECORD_LOCKED_MESSAGE }
  if (res.status === 'changed') {
    return { ok: false, error: 'An earlier copy appeared since this page loaded — nothing was deleted. Refresh the page.' }
  }
  if (res.status !== 'ok') return { ok: false, error: 'Could not delete the copies — nothing was changed. Try again.' }

  const deletedIds = res.deleted_ids ?? []
  const skippedEditedIds = res.skipped_edited_ids ?? []
  // One audit row per deletion, awaited (see deleteQuickRepeats).
  await Promise.all(deletedIds.map((id) =>
    logAuditEvent({
      action: AUDIT_ACTIONS.soundoff_duplicate.resolve,
      resourceType: input.source === 'guard' ? 'guard_soundoffs' : 'sa_soundoffs',
      resourceId: id,
      metadata: { source: input.source, operation: 'keep_earliest', kept_id: input.keepId },
    }).catch(() => {}),
  ))

  const done = new Set([...deletedIds, ...skippedEditedIds])
  return { ok: true, deletedIds, skippedEditedIds, skippedOtherIds: ids.filter((id) => !done.has(id)) }
}

const TAG_FAILED = 'Tag failed — check your connection and try again.'
const TAG_NOT_A_PAIR = "Another Start or End of this guard sits between these two sound-offs, so they can't be tagged as one Start + End pair. Review this guard's sound-offs first."
// #2690: the gap becomes the End's hours, so this tool shares the 48 h correction cap (MAX_CORRECTION_HOURS); it used to refuse only what overflows numeric(5,2).
const TAG_TOO_FAR = 'These two sound-offs are too far apart to be one shift (over 48 hours). Fix or delete them separately.'
const TAG_NOT_POSITIVE = "These two sound-offs changed while you were tagging them, so the later one no longer comes after the earlier one. Refresh and try again."

// Convert a duplicate pair into a real Start + End pair. The earlier-submitted
// row becomes type='start'; the later one becomes type='end' with hours_rendered
// derived from the gap between the two submissions (rounded to 0.5h to match
// what the form accepts). Both rows keep their existing photo/GPS/audit fields
// — only the type / hours change. The dtr_entries trigger picks up the new
// shape automatically (CLAUDE.md invariant #2).
// authz-ok: super-admin-only — hasSuperAdminRole is strictly stronger than the classification axis, which super_admin bypasses entirely
export async function tagAsStartEnd(input: {
  source: 'guard' | 'sa'
  earlierId: string
  laterId: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const auth = await requireSuperAdmin()
  if (!auth.ok) return auth

  const supabase = await createClient()
  const table = input.source === 'guard' ? 'guard_soundoffs' : 'sa_soundoffs'

  // Re-read both rows to compute the gap and to make sure neither was
  // already converted in another tab.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: rows, error: readErr } = await (supabase as any)
    .from(table)
    .select(input.source === 'sa' ? 'id, submitted_at, type, sa_id' : 'id, submitted_at, type')
    .in('id', [input.earlierId, input.laterId])
  if (readErr) { console.error('[soundoff-duplicates] tag read failed', { error: readErr }); return { ok: false, error: TAG_FAILED } }
  if (!rows || rows.length !== 2) {
    return { ok: false, error: 'One or both sound-offs not found.' }
  }

  type Row = { id: string; submitted_at: string; type: string; sa_id?: string | null }
  const sorted = (rows as Row[]).slice().sort((a, b) => a.submitted_at.localeCompare(b.submitted_at))
  if (sorted[0].id !== input.earlierId) {
    return { ok: false, error: 'Submission order changed — refresh and try again.' }
  }

  const earlier = sorted[0]
  const later = sorted[1]
  // Only for two Starts (the second meant as the End). Two same-day Ends are
  // usually the previous night's close + today's close: on 2026-09-28 five
  // such pairs were retagged and each morning End became a phantom Start,
  // leaving the overnight duty unclosed in SA payroll.
  if (earlier.type !== 'start' || later.type !== 'start') {
    return { ok: false, error: 'Only two Start sound-offs can be tagged as Start + End. Two Ends usually close two different shifts — delete one instead if it is a real duplicate.' }
  }
  const gapHours = (new Date(later.submitted_at).getTime() - new Date(earlier.submitted_at).getTime()) / 3_600_000
  if (gapHours <= 0) return { ok: false, error: 'Gap must be positive.' }
  const hoursRendered = Math.round(gapHours * 2) / 2  // nearest 0.5

  // SA rows: retyping changes the duty ledger like a correction does, so it goes through the locked, all-or-nothing RPC
  // (retag_sa_soundoff_pair_guarded): the duty engine judges it first on the canonical read the RPC then pins by fingerprint, and the
  // RPC refuses a settled (submitted or decided) padded window under the per-SA lock. Fails closed (no service role, no SA, mixed SAs).
  if (input.source === 'sa') {
    if (!hasAdminClient() || sorted.some((r) => !r.sa_id) || sorted[0].sa_id !== sorted[1].sa_id) return { ok: false, error: SUBMITTED_WINDOW_UNKNOWN }
    const saId = sorted[0].sa_id as string
    const admin = createAdminClient()
    const own = await assertNotOwnRecord({ actorId: auth.userId, admin }, saId)
    if (!own.ok) return { ok: false, error: own.error }
    const prepared = await prepareGuardedChange(admin, {
      saId,
      change: { kind: 'retag', earlierId: earlier.id, laterId: later.id },
      named: sorted.map((r) => ({ id: r.id, sa_id: saId, submitted_at: r.submitted_at, type: r.type as SoundoffRow['type'], status: 'on_duty' as const, shift: null, deleted_at: null })),
      nowIso: new Date().toISOString(),
    })
    if (!prepared.ok) return { ok: false, error: prepared.error }
    const out = await commitGuardedRetag(admin, {
      actorId: auth.userId, startId: earlier.id, endId: later.id, expectedFingerprint: prepared.fingerprint, ts: prepared.ts,
    })
    if (!out.ok) return { ok: false, error: out.message }
    await logAuditEvent({
      action: AUDIT_ACTIONS.soundoff_duplicate.resolve,
      resourceType: 'sa_soundoffs',
      resourceId: `${earlier.id}+${later.id}`,
      metadata: {
        source: 'sa',
        operation: 'tag_as_start_end',
        earlier_id: earlier.id,
        later_id: later.id,
        hours_rendered: hoursRendered,
        prior_types: { earlier: earlier.type, later: later.type },
      },
    }).catch(() => {})
    return { ok: true }
  }

  // Guard rows store the gap as hours_rendered: refuse before any write a gap over the 48 h correction cap (#2690; a ~64-day gap, ~1536 h, also
  // overflows numeric(5,2), #2450). The attempt below re-checks it on its own snapshot. Gaps up to 48 h tag as before.
  if (hoursRendered > MAX_CORRECTION_HOURS) return { ok: false, error: TAG_TOO_FAR }

  // Guard rows: the earlier row is already a Start (checked above), so the retag is ONE change, the later Start becoming an End with its
  // hours. It commits under the guard's lock (edit_guard_soundoff_locked, super-admin right, re-read under the lock: the app judges nothing but the pair, the DB re-reads
  // and pins the guard's whole Start / End neighbourhood), so it cannot interleave with a delete / edit of the same guard's rows.
  if (!hasAdminClient()) return { ok: false, error: 'Service role not configured.' }
  const admin = createAdminClient()
  type TagAttempt = { status: 'ok' | 'conflict' | 'error'; error?: string; hours?: number }
  const changed: TagAttempt = { status: 'error', error: 'Submission order changed — refresh and try again.' }
  const attempt = async (): Promise<TagAttempt> => {
    const found = await readLiveRow(admin, later.id)
    if (found.kind === 'error') return { status: 'error', error: TAG_FAILED }
    if (found.kind === 'gone' || found.row.type !== 'start') return changed
    const snapshot = await loadGuardStartEndRows(admin, found.row.guard_id, found.row.submitted_at)
    if (!snapshot) return { status: 'error', error: TAG_FAILED }
    // Judged on the same read the RPC pins: the earlier copy must still be a live Start of this guard.
    const first = snapshot.find((r) => r.id === earlier.id)
    if (!first || first.type !== 'start') return changed
    // R2-B5: the hours below are the gap between the pair; the End anchors to the latest Start before it, so any other live Start / End strictly
    // between the two (read on the same snapshot the RPC pins) means the pair is not what the End would close: refuse, fixed text.
    const lo = parseMicros(first.submitted_at)
    const hi = parseMicros(found.row.submitted_at)
    if (lo === null || hi === null) return { status: 'error', error: TAG_FAILED }
    // R3-B3: the hours come from THIS attempt's snapshot (the one the pair check and the RPC pin use), not from the first session read
    if (hi <= lo) return { status: 'error', error: TAG_NOT_POSITIVE }
    const guardHours = Math.round(((hi - lo) / 3_600_000_000) * 2) / 2  // nearest 0.5
    if (guardHours > MAX_CORRECTION_HOURS) return { status: 'error', error: TAG_TOO_FAR }
    if (snapshot.some((r) => {
      const us = r.id === earlier.id || r.id === later.id ? null : parseMicros(r.submitted_at)
      return us !== null && us > lo && us < hi
    })) return { status: 'error', error: TAG_NOT_A_PAIR }
    // #2695 (owner 2026-11-28): an End on the actor's OWN employee record stays inside the 0.5-24 filing range on every staff path, this one
    // included (the locked RPC runs as the service role, which the hours trigger exempts). Read only for hours outside the range; fails closed.
    if (!isSoundoffHoursInRange(guardHours)) {
      const own = await loadOwnEmployeeIds(admin, auth.userId)
      if (!own.ok) return { status: 'error', error: TAG_FAILED }
      if (own.ids.has(found.row.guard_id)) return { status: 'error', error: SOUNDOFF_HOURS_ERROR }
    }
    const res = await editGuardSoundoffLocked(admin, {
      actorId: auth.userId, right: 'super-admin', row: found.row,
      // #3342: a material End change carries a reason at the database boundary; the retag sends the fixed system code
      patch: { type: 'end', hours_rendered: guardHours, edit_reason_code: 'duplicate_or_system_error' },
      rows: snapshot, cells: [], dates: [], unconfirmDate: null,
    })
    switch (res.status) {
      case 'ok': return { status: 'ok', hours: guardHours }
      case 'conflict': return { status: 'conflict' }
      case 'busy': return { status: 'error', error: LOCKED_WRITE_BUSY }
      case 'gone': return changed
      // The database's one-store refusal (#2497): a fixed sentence on the FIRST attempt, never retried (only `conflict` re-judges) and never the busy text.
      case 'one-store': return { status: 'error', error: oneStoreDbMessage(res.error) }
      // #3342 (R1-F2): the retag's two refusals a retry can never fix, with the PR's own sentences (a retry message would loop the person resolving duplicates)
      case 'own_record_locked': return { status: 'error', error: OWN_RECORD_LOCKED_MESSAGE }
      case 'end_report_pending': return { status: 'error', error: "Review the guard's pending report first, then correct the hours." }
      default:
        console.error('[soundoff-duplicates] tag later row failed', { status: res.status, code: typeof res.error?.code === 'string' ? res.error.code : null })
        return { status: 'error', error: TAG_FAILED }
    }
  }
  const tagged = await retryOnConflict(attempt, { status: 'error', error: LOCKED_WRITE_BUSY } as TagAttempt)
  if (tagged.status !== 'ok') return { ok: false, error: tagged.error ?? TAG_FAILED }

  await logAuditEvent({
    action: AUDIT_ACTIONS.soundoff_duplicate.resolve,
    resourceType: 'guard_soundoffs',
    resourceId: `${earlier.id}+${later.id}`,
    metadata: {
      source: input.source,
      operation: 'tag_as_start_end',
      earlier_id: earlier.id,
      later_id: later.id,
      hours_rendered: tagged.hours,
      prior_types: { earlier: earlier.type, later: later.type },
    },
  }).catch(() => {})

  return { ok: true }
}

// Bulk-resolve "quick repeats" — the same sound-off sent again within a minute
// (lib/soundoff/quick-repeats.ts). The client sends the ids it SHOWED the
// super admin; soundoff_delete_quick_repeats (migration 20260928170000) then,
// in ONE transaction, locks each touched group, re-checks it is still a
// within-a-minute repeat with no admin-edited row, re-picks the keeper and
// soft-deletes only requested non-keeper ids. Planning here and updating later
// could delete the last copy if another admin removed the keeper in between.
// authz-ok: super-admin-only — hasSuperAdminRole is strictly stronger than the classification axis, which super_admin bypasses entirely
export async function deleteQuickRepeats(input: {
  deleteIds: string[]
}): Promise<{ ok: true; deleted: number; skipped: number } | { ok: false; error: string }> {
  const auth = await requireSuperAdmin()
  if (!auth.ok) return auth
  if (!hasAdminClient()) return { ok: false, error: 'Service role not configured.' }
  const ids = Array.isArray(input.deleteIds) ? [...new Set(input.deleteIds)] : []
  if (ids.length === 0) return { ok: false, error: 'Nothing to delete.' }
  if (ids.length > MAX_BULK_IDS || !ids.every((id) => UUID_RE.test(id))) {
    return { ok: false, error: 'Invalid selection — refresh the page and try again.' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await withDeadlockRetry(async () => await (createAdminClient() as any).rpc('soundoff_delete_quick_repeats', {
    p_delete_ids: ids,
    p_actor: auth.userId,
    p_max_gap_seconds: QUICK_REPEAT_MAX_GAP_SECONDS,
  }), { label: 'soundoff-duplicate-quick-repeats', deadlockOnly: true })
  // No pre-filter here: the ids mix guard and SA rows and soundoff_delete_quick_repeats SKIPS settled SA rows itself (under the
  // per-SA locks), so they come back as `skipped` below. A raised sa_settled_window (defensive) is mapped like the others.
  if (error) return { ok: false, error: rpcRefusal(error, 'Could not delete the repeats — nothing was changed. Try again.') }

  const deleted = (data ?? []) as Array<{ source: 'guard' | 'sa'; deleted_id: string; kept_id: string }>
  // Awaited, not fire-and-forget: a request can end before a detached insert
  // settles, and every deletion must leave its audit row (with the keeper).
  await Promise.all(deleted.map((d) =>
    logAuditEvent({
      action: AUDIT_ACTIONS.soundoff_duplicate.resolve,
      resourceType: d.source === 'guard' ? 'guard_soundoffs' : 'sa_soundoffs',
      resourceId: d.deleted_id,
      metadata: { source: d.source, operation: 'bulk_quick_repeat', kept_id: d.kept_id },
    }).catch(() => {}),
  ))

  return { ok: true, deleted: deleted.length, skipped: ids.length - deleted.length }
}
