'use server'

import { revalidatePath } from 'next/cache'
import { requireSAScope, getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { requireAdminSectionEdit, requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent } from '@/lib/audit-log'
import { createClient } from '@/lib/supabase/server'
import { isValidPeriodKey, quarterLabel, quarterRange } from '@/lib/client-exams/periods'
import { loadOpenPeriodKeys } from '@/lib/client-exams/open-periods'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { loadClientExamDefs } from '@/lib/client-exams/loader'
import {
  resolveExamHomeStore,
  resolveSlotHome,
  validateScoreInput,
  type SlotLinkRef,
} from '@/lib/client-exams/summary-pure'

const CLIENT_NAME = 'McDonalds'
const PAGE_PATH = '/dashboard/reports/securityassistant/mcdonalds/exam-summary'

export interface SaveCellResult {
  ok?: true
  error?: string
  message?: string
  retryAfter?: number
  /** Echoed back so the grid can show "saved by … just now" without a refetch. */
  saved?: { score: number | null; note: string | null; encodedAt: string }
}

/**
 * The gate for every write here.
 *
 * Two complementary axes, per CLAUDE.md's "mirror-image trap":
 *  • ROLE — `requireSAScope()` admits sa / supervisor / admin. SAs are the
 *    primary encoders, so this can never become `requireAdminSectionEdit`.
 *  • CLASSIFICATION — `requireSectionEdit('reports-sa')` narrows admins whose
 *    classification denies write on the SA reports section. It deliberately
 *    passes non-admins straight through, so it is not a substitute for the
 *    role check above.
 * The per-detachment SCOPE axis is applied per row by the callers below.
 */
async function encodeGate() {
  const scope = await requireSAScope()
  if (scope.error || !scope.user) {
    return { error: scope.error ?? 'Not authenticated', scope: null as null }
  }
  const rbac = await requireSectionEdit('reports-sa')
  if (!rbac.ok) return { error: rbac.error, scope: null as null }
  return { error: null as null, scope }
}

interface ResolvedTarget {
  clientId: string
  detachmentId: string | null
}

/**
 * Confirm the guard belongs to a store of this client that the viewer may edit,
 * and resolve the store to stamp on the score row.
 *
 * The home store is derived by `resolveExamHomeStore` — the SAME helper the
 * grid uses — so a row the page renders as editable is a row this action will
 * accept. Its three proofs, in order:
 *  1. SLOT — the guard sits in a Manpower slot at one of the client's stores.
 *  2. ASSIGNED — `employees.detachment_id` is one of the client's stores.
 *  3. BORROWED IN — assigned elsewhere, but actually worked one of the client's
 *     stores inside this quarter.
 * The resolved store must then fall inside the viewer's accessible set, so this
 * widens who can be encoded, never who may encode them.
 */
async function resolveTarget(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  isAdmin: boolean,
  employeeId: string,
  period: string,
): Promise<{ error: string } | ResolvedTarget> {
  const { data: client } = await supabase
    .from('clients')
    .select('id')
    .eq('name', CLIENT_NAME)
    .maybeSingle()
  if (!client?.id) return { error: 'Client not found.' }

  const { data: employee } = await supabase
    .from('employees')
    .select('id, status, employee_type, detachment_id, detachments!detachment_id(client_id, status)')
    .eq('id', employeeId)
    .maybeSingle()
  if (!employee) return { error: 'Guard not found.' }
  if (isPermanentOutStatus(employee.status)) {
    return { error: 'That guard is no longer employed.' }
  }

  const allowed = await getSaActionableDetachmentIds(supabase, userId, isAdmin)
  const inScope = (id: string | null | undefined) =>
    !!id && (allowed === null || allowed.includes(id))

  const range = quarterRange(period)
  const [{ data: storeRows }, { data: slotRows }, { data: duty }] = await Promise.all([
    // The client's active stores — the universe a slot link has to point into,
    // and the source of the store NAME the refusal below quotes back.
    supabase.from('detachments').select('id, name, status').eq('client_id', client.id),
    supabase
      .from('branch_guard_slots')
      .select('detachment_id, slot_number')
      .eq('employee_id', employeeId)
      .not('detachment_id', 'is', null),
    supabase.rpc('client_exam_duty_stores', {
      p_client_id: client.id,
      p_start: range.start,
      p_end: range.end,
    }),
  ])

  const activeStoreNames = new Map(
    ((storeRows ?? []) as { id: string; name: string; status: string }[])
      .filter((d) => (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(d.status))
      .map((d) => [d.id, d.name]),
  )

  // Duty days this quarter, by store — both the slot tie-break and the
  // borrowed-in anchor read off this.
  const dutyDaysByDet = new Map<string, number>()
  for (const row of (duty ?? []) as {
    employee_id: string
    detachment_id: string
    days: number
  }[]) {
    if (row.employee_id !== employeeId) continue
    if (!activeStoreNames.has(row.detachment_id)) continue
    dutyDaysByDet.set(
      row.detachment_id,
      (dutyDaysByDet.get(row.detachment_id) ?? 0) + (Number(row.days) || 0),
    )
  }

  const slotLinks: SlotLinkRef[] = ((slotRows ?? []) as {
    detachment_id: string
    slot_number: number
  }[])
    .filter((r) => activeStoreNames.has(r.detachment_id))
    .map((r) => ({ detachmentId: r.detachment_id, slotNumber: r.slot_number }))

  let dutyAnchorInScope: string | null = null
  for (const [detachmentId, days] of dutyDaysByDet) {
    if (!inScope(detachmentId)) continue
    if (dutyAnchorInScope === null || days > (dutyDaysByDet.get(dutyAnchorInScope) ?? 0)) {
      dutyAnchorInScope = detachmentId
    }
  }

  const assignedDetachmentId =
    employee.detachment_id && activeStoreNames.has(employee.detachment_id)
      ? (employee.detachment_id as string)
      : null

  const homeId = resolveExamHomeStore({
    slotHome: resolveSlotHome(slotLinks, dutyDaysByDet),
    assignedDetachmentId,
    assignedInScope: inScope(assignedDetachmentId),
    dutyAnchorInScope,
  })

  if (!homeId) return { error: 'That guard is not posted to a McDonald’s store you supervise.' }
  if (!inScope(homeId)) {
    // Name the store. "Outside your assigned stores" on its own sends the SA
    // hunting through their own list for a store that was never the problem —
    // the guard is manned somewhere else entirely.
    const name = activeStoreNames.get(homeId)
    return {
      error: name
        ? `That guard is manned at ${name}, which is outside your assigned stores.`
        : 'That store is outside your assigned stores.',
    }
  }

  return { clientId: client.id, detachmentId: homeId }
}

/**
 * Save one cell of the grid. An emptied cell deletes its row rather than
 * storing a blank one, so "never encoded" and "encoded as nothing" stay
 * distinguishable in the encoding-progress stat.
 */
export async function saveClientExamCell(input: {
  employeeId: string
  period: string
  examKey: string
  /** Raw text straight from the input; validated here, not just client-side. */
  value: string
}): Promise<SaveCellResult> {
  const { error: gateError, scope } = await encodeGate()
  if (gateError || !scope?.user) return { error: gateError ?? 'Not authorised' }

  if (!isValidPeriodKey(input.period)) return { error: 'Invalid quarter.' }

  const limit = await gate('client_exam_encode', `user:${scope.user.id}`, {
    userId: scope.user.id,
    resourceType: 'client_exam_scores',
    resourceId: `${input.employeeId}:${input.period}:${input.examKey}`,
  })
  if (!limit.allowed) return rateLimitError(limit, 'client_exam_encode')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = scope.supabase as any
  const target = await resolveTarget(
    supabase,
    scope.user.id,
    scope.isAdmin,
    input.employeeId,
    input.period,
  )
  if ('error' in target) return { error: target.error }

  // The open-quarter check. This action is its own POST endpoint with a stable
  // id, so hiding a quarter's tab does not by itself close encoding on it.
  const open = await loadOpenPeriodKeys(supabase, target.clientId)
  if (!open.includes(input.period)) {
    return { error: 'That quarter is closed for encoding.' }
  }

  const defs = await loadClientExamDefs(scope.supabase, target.clientId)
  const def = defs.find((d) => d.examKey === input.examKey)
  if (!def) return { error: 'Unknown exam column.' }

  let score: number | null = null
  let note: string | null = null
  if (def.kind === 'score') {
    const parsed = validateScoreInput(input.value, def)
    if (!parsed.ok) return { error: parsed.error }
    score = parsed.value
  } else {
    const trimmed = input.value.trim()
    if (trimmed.length > 2000) return { error: 'Feedback is limited to 2000 characters.' }
    note = trimmed === '' ? null : trimmed
  }

  const isEmpty = score === null && note === null
  if (isEmpty) {
    const { error: delErr } = await supabase
      .from('client_exam_scores')
      .delete()
      .eq('employee_id', input.employeeId)
      .eq('period', input.period)
      .eq('exam_key', input.examKey)
    if (delErr) return { error: 'Could not clear that cell. Please try again.' }
  } else {
    const encodedAt = new Date().toISOString()
    const { error: upErr } = await supabase.from('client_exam_scores').upsert(
      {
        client_id: target.clientId,
        employee_id: input.employeeId,
        detachment_id: target.detachmentId,
        period: input.period,
        exam_key: input.examKey,
        score,
        note,
        encoded_by: scope.user.id,
        encoded_at: encodedAt,
      },
      { onConflict: 'employee_id,period,exam_key' },
    )
    if (upErr) return { error: 'Could not save that score. Please try again.' }
  }

  await logAuditEvent({
    action: isEmpty ? 'client_exam_score_cleared' : 'client_exam_score_saved',
    resourceType: 'client_exam_scores',
    resourceId: `${input.employeeId}:${input.period}:${input.examKey}`,
    metadata: { period: input.period, exam_key: input.examKey, score, has_note: note !== null },
  })

  revalidatePath(PAGE_PATH)
  return {
    ok: true,
    saved: { score, note, encodedAt: new Date().toISOString() },
  }
}

export interface PeriodToggleResult {
  ok?: true
  error?: string
  message?: string
  retryAfter?: number
  /** The open quarters after the change, so the strip re-renders immediately. */
  openPeriods?: string[]
}

/**
 * Open or close a quarter for this client.
 *
 * Admin-only, unlike the encoding action above: which quarters exist is a
 * client-calendar decision, not an SA one. `requireAdminSectionEdit` pairs the
 * tier assert with the classification narrowing, matching the table's
 * admin-only RLS so a supervisor gets an honest denial instead of an RLS error.
 *
 * Closing never touches `client_exam_scores` — the rows stay, and reopening the
 * quarter shows them again exactly as they were.
 */
export async function setClientExamPeriodOpen(input: {
  period: string
  isOpen: boolean
}): Promise<PeriodToggleResult> {
  const rbac = await requireAdminSectionEdit('reports-sa', 'open or close exam quarters')
  if (!rbac.ok) return { error: rbac.error }

  if (!isValidPeriodKey(input.period)) return { error: 'Invalid quarter.' }

  const limit = await gate('client_exam_period_toggle', `user:${rbac.access.userId}`, {
    userId: rbac.access.userId,
    resourceType: 'client_exam_periods',
    resourceId: input.period,
  })
  if (!limit.allowed) return rateLimitError(limit, 'client_exam_period_toggle')

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supaAny = supabase as any

  const { data: client } = await supaAny
    .from('clients')
    .select('id')
    .eq('name', CLIENT_NAME)
    .maybeSingle()
  if (!client?.id) return { error: 'Client not found.' }

  // Never leave the page with nothing to show: the last open quarter stays open.
  const openNow = await loadOpenPeriodKeys(supaAny, client.id)
  if (!input.isOpen && openNow.length <= 1 && openNow.includes(input.period)) {
    return { error: 'At least one quarter has to stay open.' }
  }

  const { error: upErr } = await supaAny.from('client_exam_periods').upsert(
    {
      client_id: client.id,
      period: input.period,
      is_open: input.isOpen,
      updated_by: rbac.access.userId,
    },
    { onConflict: 'client_id,period' },
  )
  if (upErr) {
    return {
      error: input.isOpen
        ? 'Could not open that quarter. Please try again.'
        : 'Could not close that quarter. Please try again.',
    }
  }

  await logAuditEvent({
    action: input.isOpen ? 'client_exam_period_opened' : 'client_exam_period_closed',
    resourceType: 'client_exam_periods',
    resourceId: `${CLIENT_NAME}:${input.period}`,
    metadata: { period: input.period, is_open: input.isOpen },
  })

  // no revalidatePath — ExamSummaryClient.toggleQuarter router.refresh()es on ok (the only path that wrote; errors return before the upsert or on its failure) (one render per click).
  return {
    ok: true,
    message: `${quarterLabel(input.period)} ${input.isOpen ? 'opened' : 'closed'}.`,
    openPeriods: await loadOpenPeriodKeys(supaAny, client.id),
  }
}
