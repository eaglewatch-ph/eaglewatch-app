// app/dashboard/admin/human-resources/experience/awards/actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
// No revalidatePath in markPrepared / markAwarded / markSkipped / revertMilestoneAward(s):
// AwardsWorklistClient router.refresh()es once per run, on success, returned failure and
// rejection alike (one render per click).
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { AWARDS_MAX_BATCH } from '@/lib/experience/constants'
import { IN_CHUNK_SIZE, selectInChunks } from '@/lib/supabase/chunked-in'
import {
  groupMilestoneReverts, REVERT_CLEARED_COLUMNS, type RevertSubject,
} from '@/lib/experience/revert-plan'

const ANNIVERSARY_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_NOTE_LEN = 500

// Kept as a local per-id-array chunker (rather than lib/supabase/chunked-in's
// selectInChunks) because markAwarded/markSkipped need PER-CHUNK success/
// error tracking to audit a partial failure honestly (finding: a chunk that
// fails after others committed must still log + report what actually
// transitioned, not just the aggregate failure) — selectInChunks flattens
// results and drops which chunk (if any) errored.
function chunk<T>(items: T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += IN_CHUNK_SIZE) out.push(items.slice(i, i + IN_CHUNK_SIZE))
  return out
}

/** Admin-only gate for award lifecycle writes + rate limit. The admin check
 *  lives in the shared requireAdminSectionEdit helper — this pattern turned out
 *  to be a repo-wide gap (requireSectionEdit passes non-admins through, so
 *  requireSupervisorOrAdmin + requireSectionEdit admitted plain supervisors,
 *  who then only failed on admin-only table RLS with a misleading error). */
async function gateAwardWrite(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const gateRes = await requireAdminSectionEdit('human-resources', 'manage loyalty awards')
  if (!gateRes.ok) return gateRes
  const rl = await rateGate('default_server_action', `user:${gateRes.access.userId}`, {
    userId: gateRes.access.userId,
    resourceType: 'experience_milestone_awards',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  return { ok: true, userId: gateRes.access.userId }
}

function normalizeNote(note: string | undefined): { ok: true; value: string | null } | { ok: false; error: string } {
  if (note == null) return { ok: true, value: null }
  const trimmed = note.trim()
  if (trimmed.length > MAX_NOTE_LEN) {
    return { ok: false, error: `Note must be ${MAX_NOTE_LEN} characters or fewer` }
  }
  return { ok: true, value: trimmed === '' ? null : trimmed }
}

export type MilestoneKey = {
  employeeId: string
  milestoneYears: number
  anniversaryDate: string
}

function isValidKey(item: unknown): item is MilestoneKey {
  if (!item || typeof item !== 'object') return false
  const r = item as Record<string, unknown>
  if (typeof r.employeeId !== 'string' || r.employeeId.trim() === '') return false
  if (typeof r.milestoneYears !== 'number' || !Number.isInteger(r.milestoneYears) || r.milestoneYears <= 0) return false
  if (typeof r.anniversaryDate !== 'string' || !ANNIVERSARY_RE.test(r.anniversaryDate)) return false
  return true
}

function isValidIdArray(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.trim() !== '')
}

/** pending -> prepared. Already-actioned milestones are silently skipped
 *  (ignoreDuplicates), not re-stamped. */
export async function markPrepared(
  items: MilestoneKey[],
  note?: string,
): Promise<{ ok: true; prepared: number } | { ok: false; error: string }> {
  const gate = await gateAwardWrite()
  if (!gate.ok) return gate

  if (!Array.isArray(items) || items.length === 0 || items.length > AWARDS_MAX_BATCH) {
    return { ok: false, error: 'Invalid selection' }
  }
  if (!items.every(isValidKey)) {
    return { ok: false, error: 'Invalid selection' }
  }

  const noteRes = normalizeNote(note)
  if (!noteRes.ok) return noteRes

  const nowIso = new Date().toISOString()
  const supabase = await createClient()
  const rows = items.map(item => ({
    employee_id: item.employeeId,
    milestone_years: item.milestoneYears,
    anniversary_date: item.anniversaryDate,
    status: 'prepared',
    prepared_at: nowIso,
    prepared_by: gate.userId,
    prepared_note: noteRes.value,
  }))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('experience_milestone_awards')
    .upsert(rows, { onConflict: 'employee_id,milestone_years,anniversary_date', ignoreDuplicates: true })
    .select('id')
  if (error) {
    console.error('[milestone-awards] prepare failed', error)
    return { ok: false, error: 'Could not save the preparation. Please try again.' }
  }
  const prepared = (data ?? []).length

  await logAuditEvent({
    action: AUDIT_ACTIONS.milestone_award.prepare,
    resourceType: 'experience_milestone_awards',
    metadata: { count: prepared, requested: items.length },
  })
  return { ok: true, prepared }
}

/** prepared -> awarded. Strict two-step: only rows currently 'prepared'
 *  transition; rows in any other status are silently not transitioned
 *  (no fake success — we surface a failure if nothing moved).
 *
 *  Chunked updates run in parallel; if one chunk fails after others
 *  committed, we still audit + report the rows that DID transition rather
 *  than losing that history behind a plain failure. */
export async function markAwarded(
  awardIds: string[],
  note?: string,
): Promise<{ ok: true; awarded: number } | { ok: false; error: string }> {
  const gate = await gateAwardWrite()
  if (!gate.ok) return gate

  if (!isValidIdArray(awardIds) || awardIds.length === 0 || awardIds.length > AWARDS_MAX_BATCH) {
    return { ok: false, error: 'Invalid selection' }
  }

  const noteRes = normalizeNote(note)
  if (!noteRes.ok) return noteRes

  const nowIso = new Date().toISOString()
  const supabase = await createClient()
  const chunks = chunk(awardIds)
  const results = await Promise.all(
    chunks.map(ids =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('experience_milestone_awards')
        .update({
          status: 'awarded',
          awarded_at: nowIso,
          awarded_by: gate.userId,
          awarded_note: noteRes.value,
          updated_at: nowIso,
        })
        .in('id', ids)
        .eq('status', 'prepared')
        .select('id'),
    ),
  )

  let transitioned = 0
  let anyFailed = false
  for (const res of results) {
    if (res.error) {
      console.error('[milestone-awards] award failed', res.error)
      anyFailed = true
    } else {
      transitioned += (res.data ?? []).length
    }
  }

  if (anyFailed) {
    if (transitioned > 0) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.milestone_award.award,
        resourceType: 'experience_milestone_awards',
        metadata: { count: transitioned, requested: awardIds.length, partial: true },
      })
      return { ok: false, error: `Only ${transitioned} of ${awardIds.length} were updated — refresh and retry the rest` }
    }
    return { ok: false, error: 'Could not save the award. Please try again.' }
  }

  if (transitioned === 0) {
    return { ok: false, error: 'No rows were awaiting award' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.milestone_award.award,
    resourceType: 'experience_milestone_awards',
    metadata: { count: transitioned, requested: awardIds.length },
  })
  return { ok: true, awarded: transitioned }
}

/** pending/prepared -> skipped. Accepts both shapes since a skip can be
 *  applied to milestones that never got a row (pending) and ones already
 *  prepared.
 *
 *  Same partial-failure handling as markAwarded: the insert (pending) and
 *  the chunked updates (prepared) are tracked individually so a failure in
 *  one doesn't erase the audit trail for what actually transitioned. */
export async function markSkipped(
  input: { pending: MilestoneKey[]; preparedIds: string[] },
  note?: string,
): Promise<{ ok: true; skipped: number } | { ok: false; error: string }> {
  const gate = await gateAwardWrite()
  if (!gate.ok) return gate

  const pending = input?.pending ?? []
  const preparedIds = input?.preparedIds ?? []
  if (!Array.isArray(pending) || !pending.every(isValidKey)) {
    return { ok: false, error: 'Invalid selection' }
  }
  if (!isValidIdArray(preparedIds)) {
    return { ok: false, error: 'Invalid selection' }
  }
  const total = pending.length + preparedIds.length
  if (total === 0 || total > AWARDS_MAX_BATCH) {
    return { ok: false, error: 'Invalid selection' }
  }

  const noteRes = normalizeNote(note)
  if (!noteRes.ok) return noteRes

  const nowIso = new Date().toISOString()
  const supabase = await createClient()

  const insertRows = pending.map(item => ({
    employee_id: item.employeeId,
    milestone_years: item.milestoneYears,
    anniversary_date: item.anniversaryDate,
    status: 'skipped',
    skipped_at: nowIso,
    skipped_by: gate.userId,
    skipped_note: noteRes.value,
  }))

  const updateChunks = chunk(preparedIds)
  const [insertRes, ...updateResults] = await Promise.all([
    insertRows.length > 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? (supabase as any)
          .from('experience_milestone_awards')
          .upsert(insertRows, { onConflict: 'employee_id,milestone_years,anniversary_date', ignoreDuplicates: true })
          .select('id')
      : Promise.resolve({ data: [], error: null }),
    ...updateChunks.map(ids =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('experience_milestone_awards')
        .update({
          status: 'skipped',
          skipped_at: nowIso,
          skipped_by: gate.userId,
          skipped_note: noteRes.value,
          updated_at: nowIso,
        })
        .in('id', ids)
        .eq('status', 'prepared')
        .select('id'),
    ),
  ])

  let transitioned = 0
  let anyFailed = false
  if (insertRes.error) {
    console.error('[milestone-awards] skip (pending) failed', insertRes.error)
    anyFailed = true
  } else {
    transitioned += (insertRes.data ?? []).length
  }
  for (const res of updateResults) {
    if (res.error) {
      console.error('[milestone-awards] skip (prepared) failed', res.error)
      anyFailed = true
    } else {
      transitioned += (res.data ?? []).length
    }
  }

  if (anyFailed) {
    if (transitioned > 0) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.milestone_award.skip,
        resourceType: 'experience_milestone_awards',
        metadata: { count: transitioned, requested: total, partial: true },
      })
      return { ok: false, error: `Only ${transitioned} of ${total} were updated — refresh and retry the rest` }
    }
    return { ok: false, error: 'Could not save the skip. Please try again.' }
  }

  if (transitioned === 0) {
    return { ok: false, error: 'Nothing to skip' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.milestone_award.skip,
    resourceType: 'experience_milestone_awards',
    metadata: { count: transitioned, requested: total },
  })
  return { ok: true, skipped: transitioned }
}

/** Steps a row back exactly one lifecycle state:
 *  awarded -> prepared; skipped -> prepared (if it had been prepared) or
 *  pending (delete); prepared -> pending (delete).
 *
 *  Thin wrapper over the batch action below so the single-row button and the
 *  bulk "Revert selected" can never disagree about what a revert means. */
export async function revertMilestoneAward(
  awardId: string,
): Promise<{ ok: true; status: 'pending' | 'prepared' } | { ok: false; error: string }> {
  if (typeof awardId !== 'string' || awardId.trim() === '') {
    return { ok: false, error: 'Invalid selection' }
  }
  const res = await revertMilestoneAwards([awardId])
  if (!res.ok) return res
  if (res.reverted === 0) {
    return { ok: false, error: 'Could not revert — row changed, refresh and retry' }
  }
  return { ok: true, status: res.toPending > 0 ? 'pending' : 'prepared' }
}

/** Bulk counterpart of revertMilestoneAward — steps every selected row back
 *  exactly one state. Mirrors markSkipped/markAwarded's shape: batched,
 *  per-operation success tracking, and an honest partial-failure report rather
 *  than losing the audit trail for whatever actually transitioned.
 *
 *  Rows are grouped into the minimum set of statements (one UPDATE per undone
 *  status + one DELETE), each guarded on the status it planned against so a
 *  row someone else moved in the meantime is skipped, not clobbered. */
export async function revertMilestoneAwards(
  awardIds: string[],
): Promise<
  | { ok: true; reverted: number; toPrepared: number; toPending: number; unchanged: number }
  | { ok: false; error: string }
> {
  const gate = await gateAwardWrite()
  if (!gate.ok) return gate

  if (!isValidIdArray(awardIds) || awardIds.length === 0 || awardIds.length > AWARDS_MAX_BATCH) {
    return { ok: false, error: 'Invalid selection' }
  }

  const supabase = await createClient()
  // Read in chunks — a select-all revert can exceed the URL length a single
  // .in() filter tolerates (repo rule: chunk per IN).
  const rows = await selectInChunks<RevertSubject>(
    awardIds,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    chunk => (supabase as any).from('experience_milestone_awards').select('id, status, prepared_at').in('id', chunk),
  ).catch((err: unknown) => {
    console.error('[milestone-awards] bulk revert read failed', err)
    return null
  })
  if (rows == null) return { ok: false, error: 'Could not revert. Please try again.' }
  if (rows.length === 0) return { ok: false, error: 'Already removed' }

  const nowIso = new Date().toISOString()
  const groups = groupMilestoneReverts(rows)

  // One UPDATE per undone status (each nulling only ITS OWN transition
  // columns), plus one DELETE for the rows with no earlier state.
  const ops: { label: string; run: () => PromiseLike<{ data: unknown[] | null; error: unknown }> }[] = []
  for (const from of ['awarded', 'skipped'] as const) {
    for (const ids of chunk(groups.toPrepared[from])) {
      ops.push({
        label: `${from}-to-prepared`,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        run: () => (supabase as any)
          .from('experience_milestone_awards')
          .update({ status: 'prepared', ...REVERT_CLEARED_COLUMNS[from], updated_at: nowIso })
          .in('id', ids)
          .eq('status', from)
          .select('id'),
      })
    }
  }
  for (const ids of chunk(groups.toPending)) {
    ops.push({
      label: 'delete-to-pending',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      run: () => (supabase as any).from('experience_milestone_awards').delete().in('id', ids).select('id'),
    })
  }

  const results = await Promise.all(ops.map(async op => ({ op, res: await op.run() })))

  let toPrepared = 0
  let toPending = 0
  let anyFailed = false
  for (const { op, res } of results) {
    if (res.error) {
      console.error('[milestone-awards] bulk revert failed', { label: op.label, error: res.error })
      anyFailed = true
      continue
    }
    const n = (res.data ?? []).length
    if (op.label === 'delete-to-pending') toPending += n
    else toPrepared += n
  }
  const reverted = toPrepared + toPending

  if (anyFailed) {
    if (reverted > 0) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.milestone_award.revert,
        resourceType: 'experience_milestone_awards',
        metadata: { count: reverted, requested: awardIds.length, toPrepared, toPending, partial: true },
      })
      return { ok: false, error: `Only ${reverted} of ${awardIds.length} were reverted — refresh and retry the rest` }
    }
    return { ok: false, error: 'Could not revert. Please try again.' }
  }

  if (reverted === 0) {
    return { ok: false, error: 'Nothing to revert' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.milestone_award.revert,
    resourceType: 'experience_milestone_awards',
    metadata: {
      count: reverted, requested: awardIds.length, toPrepared, toPending,
      ...(groups.unrevertable.length > 0 ? { unrevertable: groups.unrevertable.length } : {}),
    },
  })
  return { ok: true, reverted, toPrepared, toPending, unchanged: awardIds.length - reverted }
}
