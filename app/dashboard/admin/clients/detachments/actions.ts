'use server'

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit, requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { snapshotStandards, notifyAfterIDOFWrite } from '@/lib/allowance/tier-crossing-orchestrator'
import { notifyAccountingAfterIdofWrite } from '@/lib/idof/accounting-notify'
import { saveIdofViaRpc, afterIdofWrite } from './[id]/idofs/save-idof'
import { checkFirstLine, rosterProblem, requiresInitialSetup } from './new/initial-setup'
import { failedStepsQuery, type CreateStep } from './new/create-nudge'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { locationFieldsChanged } from '@/lib/detachments/geocode-report'
import { resolveLocation } from '@/lib/detachments/resolve-location'
import type { DetachmentStatus, RelieverRatio, TimekeepingMode, SupervisorDayOff } from '@/types/master-lists'
import { setDetachmentStatus, saveDetachmentLifecycle } from '@/lib/detachments/status-change'
import { TERMINATION_COPY, validateTerminationDate, validateReopen, mapTerminationDbError, makeStatusUndoToken, type ReopenChoice } from '@/lib/detachments/termination'
import { parseLifecycleForm, lifecycleChanged, type DetachmentFormState } from '@/lib/detachments/lifecycle-form'
import { upsertScreeningCriteriaFromForm } from '@/lib/screening/data'
import { SUPERVISOR_DAY_OFF_VALUES } from '@/types/master-lists'
import { matchClientByName } from '@/lib/website-leads/client-match'
import { markInquiryConverted, isInquiryConverted } from '@/lib/website-leads/conversion'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isValidPhPhone, normalizePhPhone } from '@/lib/detachments/phone'
import { shouldNudgeMissingRecipients, MISSING_RECIPIENTS_NUDGE, detachmentEmailCollidesWithClient, EMAIL_COLLISION_WARNING, DEPARTED_SUPERVISOR_WARNING_TAIL } from '@/lib/detachments/remediation'
import { diffFields } from '@/lib/detachments/diff-fields'
import { shouldBlockDelete, withoutCascadeLedgers, type DeleteBlocker } from '@/lib/detachments/delete-guard'
import { duplicateBlockError, loadNameCandidates } from '@/lib/detachments/similar-names'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { parseEmailDayInput } from '@/lib/ddo/cadence'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'
import { changeClassificationCore } from '@/lib/mcdo-stores/classify-detachment'
import { loadLinkedStoreCode } from '@/lib/mcdo-stores/post-store-type'
import { RECON_CLASSIFICATIONS, type ReconClassification } from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/types'

// All form-writable detachment fields that we track in the per-field audit
// history.  Geocode / photo / system columns are intentionally excluded — those
// are set by infrastructure, not by the admin editing the form.
const UPDATE_TRACKED_KEYS = [
  'name', 'city', 'area', 'client_id', 'batch_id', 'status', 'reliever_ratio',
  'ddo_shift_hours', 'address_1', 'address_2', 'contact_number', 'email',
  'shift_cutoff_time', 'start_date', 'end_date', 'map_embed_url', 'height_req',
  'education_req', 'uniform_type', 'iot_required', 'additional_req',
  'ppe_exposed', 'ojt_allowance', 'lady_guard_required', 'lg_height_req', 'final_interview_by',
  'primary_contact', 'ojt_days', 'min_years_experience', 'final_interview_done', 'client_email_recipients',
  'remarks', 'timekeeping_mode', 'md_bdo_pattern', 'dar_submit_deadline_minutes',
  'dtr_filing_start_date', 'dtr_filing_start_source',
  'supervisor_day_off', 'dmc_signatory_name', 'dmc_signatory_title',
  'dmc_signatory_email', 'dmc_signatory_phone', 'ddo_email_paused', 'ddo_auto_email_enabled', 'ddo_email_day',
  'parent_detachment_id', 'is_main_office',
] as const

// The main/sub link is saved in its OWN step before the lifecycle step (spec 5.3) and audits itself, so the final
// field-diff audit excludes these two keys.
const LINK_KEYS = ['parent_detachment_id', 'is_main_office'] as const
const FIELD_DIFF_KEYS = UPDATE_TRACKED_KEYS.filter((k) => !(LINK_KEYS as readonly string[]).includes(k))

const LIST_PATH = '/dashboard/admin/clients/detachments'
const MCDO_STORES_PATH = '/dashboard/reports/securityassistant/mcdonalds/stores'

// ── McDo store type (post form) ────────────────────────────────────────────────────────────────────────────────────────
type StoreTypeChange = { expected: ReconClassification | null; to: 'franchise' | null }
const STORE_TYPE_READ_ONLY = "You can't change the McDo store type: your access to McDo reconciliation is read-only."

/**
 * Only an ACTUAL change counts: Franchise asked while the form's baseline is not franchise, or Corporate asked while it is franchise.
 * An absent / disabled / unchanged field, or Corporate over roving / non-store / no-store-found, is no change and no call, so an unrelated
 * save never touches the reviewer, the note or the post's AI work.
 */
function resolveStoreTypeChange(fd: FormData): { change: null } | { change: StoreTypeChange } {
  const asked = fd.get('mcdo_store_type')
  const raw = String(fd.get('mcdo_store_type_expected') ?? '')
  const expected = (RECON_CLASSIFICATIONS as string[]).includes(raw) ? (raw as ReconClassification) : null
  if (asked === 'franchise' && expected !== 'franchise') return { change: { expected, to: 'franchise' } }
  if (asked === 'corporate' && expected === 'franchise') return { change: { expected, to: null } }
  return { change: null }
}

/** The gate half: a real change for a McDo post needs the reports-sa edit gate on top of clients, in BOTH directions, BEFORE any write. */
async function planStoreTypeChange(
  fd: FormData,
  clientId: string | null,
): Promise<{ error: string } | { change: StoreTypeChange | null; reviewerId: string }> {
  if (clientId !== MCDO_CLIENT_ID) return { change: null, reviewerId: '' }
  const { change } = resolveStoreTypeChange(fd)
  if (!change) return { change: null, reviewerId: '' }
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: STORE_TYPE_READ_ONLY }
  return { change, reviewerId: gate.access.userId }
}

/** Runs AFTER the post write (the compare-and-set reads the post's stored client). Returns null when saved, else why it was not. */
async function applyStoreTypeChange(
  detachmentId: string,
  plan: { change: StoreTypeChange; reviewerId: string },
): Promise<'stale' | 'linked' | 'list' | 'other' | null> {
  try {
    const res = await changeClassificationCore(createAdminClient(), {
      // #2776: the post form never shows a roving list, so the list it "saw" is empty: the database refuses to leave roving over a non-empty one.
      detachmentId, expected: plan.change.expected, to: plan.change.to, note: null, reviewerId: plan.reviewerId, seenStoreIds: [],
    })
    if ('error' in res) return res.stale ? 'stale' : res.linked ? 'linked' : res.listChanged ? 'list' : 'other'
  } catch {
    console.error('[detachments] McDo store type change threw')
    return 'other'
  }
  revalidatePath(`${MCDO_STORES_PATH}/reconcile`); revalidatePath(MCDO_STORES_PATH)
  return null
}

/** The partial-save wording for an edit: the post is already saved, only the store type is not. */
async function storeTypeFailureText(supabase: unknown, detachmentId: string, why: 'stale' | 'linked' | 'list' | 'other'): Promise<string> {
  if (why === 'stale') return 'Post saved, but the McDo store type was not changed: it changed since you opened the form. Reload and set it again.'
  if (why === 'linked') {
    const code = await loadLinkedStoreCode(supabase, detachmentId).catch(() => null)
    return `Post saved, but the McDo store type was not changed: the post is linked to ${code ? `store ${code}` : 'a store'}. Unlink it on Reconcile first.`
  }
  if (why === 'list') return 'Post saved, but the McDo store type was not changed: this post is roving and has stores on its list. Change it on Reconcile, where you can see the list.'
  return 'Post saved, but the McDo store type could not be saved: set it on Reconcile.'
}

const VALID_TIMEKEEPING_MODES: TimekeepingMode[] = ['phone_soundoff', 'biometrics']
const VALID_RELIEVER_RATIOS: RelieverRatio[] = ['4:1', '5:1', '6:1']

const BATCH_REQUIRED_ERROR = 'Choose a payroll batch for this store. The DMC and payroll periods need it.'

function parseFormData(fd: FormData): ReturnType<typeof _parseFormDataInner> | { _error: string } {
  return _parseFormDataInner(fd)
}

const PHONE_FIELDS = [
  ['contact_number', 'Contact number'],
  ['dmc_signatory_phone', 'the DMC signatory'],
] as const

// Validate the (already-normalized) phone fields. On update, pass `prev` (the
// stored values) so an untouched legacy value that predates this validation
// never blocks an unrelated edit — only newly-entered or changed values are
// rejected. On create (no `prev`) every non-blank value is validated.
function validateDetachmentPhones(
  parsed: { contact_number: string | null; dmc_signatory_phone: string | null },
  prev?: { contact_number: string | null; dmc_signatory_phone: string | null } | null,
): string | null {
  for (const [field, label] of PHONE_FIELDS) {
    const v = parsed[field]
    if (!v) continue
    if (prev && v === prev[field]) continue // unchanged → grandfather
    if (!isValidPhPhone(v)) return `Enter a valid PH phone number for ${label} (e.g. 0917 123 4567).`
  }
  return null
}

/**
 * Server-side half of the near-duplicate name guard. The form warns live, but a
 * submit can outrun that debounce, so the authoritative check runs here.
 *
 * Deliberately narrow: ONLY the `duplicate` tier (identical after normalising
 * spelling/punctuation, same client) is stopped, and even then it's a soft stop
 * the admin clears by ticking "Save anyway". Similar-but-not-identical names
 * are left to the advisory panel — the fleet has three genuine "Congressional"
 * McDo sites, and blocking on similarity would reject valid rows.
 *
 * Returns an error string to surface, or null to proceed.
 */
async function checkDuplicateName(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  fd: FormData,
  input: { name: string; clientId: string | null; excludeId?: string | null },
): Promise<string | null> {
  const confirmed = fd.get('confirm_similar') === 'on'
  if (confirmed || !input.clientId) return null
  const candidates = await loadNameCandidates(supabase, input.clientId)
  return duplicateBlockError(
    candidates,
    { name: input.name, clientId: input.clientId, excludeId: input.excludeId ?? null },
    confirmed,
  )
}

function _parseFormDataInner(fd: FormData) {
  const rawTimekeeping = String(fd.get('timekeeping_mode') ?? 'phone_soundoff')
  if (!VALID_TIMEKEEPING_MODES.includes(rawTimekeeping as TimekeepingMode)) {
    return { _error: `Invalid timekeeping_mode: ${rawTimekeeping}` }
  }

  const rawMdBdo = (fd.get('md_bdo_pattern') as string | null)?.trim() || null
  if (rawMdBdo !== null && !VALID_RELIEVER_RATIOS.includes(rawMdBdo as RelieverRatio)) {
    return { _error: `Invalid md_bdo_pattern: ${rawMdBdo}` }
  }

  const dtrFilingStart = (fd.get('dtr_filing_start_date') as string)?.trim() || null

  const rawSupDayOff = fd.getAll('supervisor_day_off')
    .map((v) => String(v).trim())
    .filter((v) => v.length > 0)
  for (const v of rawSupDayOff) {
    if (!SUPERVISOR_DAY_OFF_VALUES.includes(v as SupervisorDayOff)) {
      return { _error: `Invalid supervisor_day_off: ${v}` }
    }
  }
  const supDayOffValue: SupervisorDayOff[] | null =
    rawSupDayOff.length === 0 ? null : (rawSupDayOff as SupervisorDayOff[])

  // Normalize phone fields here; VALIDATION is done by the caller (create vs
  // update) so an untouched legacy value that predates this validation never
  // blocks an unrelated edit — see validateDetachmentPhones below.
  const rawContactNumber = (fd.get('contact_number') as string)?.trim() || null
  const normalizedContactNumber = rawContactNumber ? normalizePhPhone(rawContactNumber) : null
  const rawDmcSignatoryPhone = (fd.get('dmc_signatory_phone') as string)?.trim() || null
  const normalizedDmcSignatoryPhone = rawDmcSignatoryPhone ? normalizePhPhone(rawDmcSignatoryPhone) : null

  return {
    detachment_id: (fd.get('detachment_id') as string)?.trim() || null,
    name: (fd.get('name') as string).trim(),
    city: ((fd.get('city') as string | null) ?? '').trim(),
    area: (fd.get('area') as string).trim(),
    client_id: (fd.get('client_id') as string) || null,
    batch_id: (fd.get('batch_id') as string) || null,
    status: fd.get('status') as DetachmentStatus,
    reliever_ratio: fd.get('reliever_ratio') as RelieverRatio,
    ddo_shift_hours: Math.max(1, Number(fd.get('ddo_shift_hours') ?? 12) || 12),
    // Basic Info additions
    address_1: (fd.get('address_1') as string)?.trim() || null,
    address_2: (fd.get('address_2') as string)?.trim() || null,
    contact_number: normalizedContactNumber,
    email: (fd.get('email') as string)?.trim() || null,
    shift_cutoff_time: (fd.get('shift_cutoff_time') as string)?.trim() || null,
    start_date: (fd.get('start_date') as string)?.trim() || null,
    end_date: (fd.get('end_date') as string)?.trim() || null,
    map_embed_url: (fd.get('map_embed_url') as string)?.trim() || null,
    height_req: (fd.get('height_req') as string)?.trim() || null,
    education_req: (fd.get('education_req') as string)?.trim() || null,
    uniform_type: (fd.get('uniform_type') as string)?.trim() || null,
    // An unticked box says "same as client" (NULL), never a deliberate No: the form cannot say one yet. updateDetachment keeps a stored No.
    iot_required: fd.get('iot_required') === 'on' ? true : null,
    additional_req: (fd.get('additional_req') as string)?.trim() || null,
    // master sheet check fields: unset stays null (a checkbox cannot say "unknown"), LG height rides along hidden while the flag is off
    ppe_exposed: fd.get('ppe_exposed') === 'true' ? true : fd.get('ppe_exposed') === 'false' ? false : null,
    ojt_allowance: fd.get('ojt_allowance') === 'true' ? true : fd.get('ojt_allowance') === 'false' ? false : null,
    lady_guard_required: fd.get('lady_guard_required') === 'on' ? true : null,
    lg_height_req: (fd.get('lg_height_req') as string)?.trim() || null,
    final_interview_by: (fd.get('final_interview_by') as string)?.trim() || null,
    primary_contact: (fd.get('primary_contact') as string)?.trim() || null,
    ojt_days: fd.get('ojt_days') ? Number(fd.get('ojt_days')) : null,
    min_years_experience: fd.get('min_years_experience') ? Number(fd.get('min_years_experience')) : null,
    final_interview_done: fd.get('final_interview_done') === 'on',
    client_email_recipients: (fd.get('client_email_recipients') as string || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
    remarks: (fd.get('remarks') as string)?.trim() || null,
    // DAR & Timekeeping configuration (Phase 0 manhour audit)
    timekeeping_mode: rawTimekeeping as TimekeepingMode,
    md_bdo_pattern: rawMdBdo as RelieverRatio | null,
    dar_submit_deadline_minutes: Math.max(1, Number(fd.get('dar_submit_deadline_minutes') ?? 120) || 120),
    // When this site began filing guard attendance in the app. NOT start_date
    // (client contract start) and NOT dar_enabled_at (DAR rollout). Streak
    // logic uses it to tell "the site wasn't live yet" (unknowable) from
    // "somebody missed a filing" (a real gap) — see duty_streak_start_evidence.
    // The tick-box is what promotes an auto-detected proposal to a confirmed
    // fact, so saving this form without touching it leaves 'inferred' alone.
    dtr_filing_start_date: dtrFilingStart,
    dtr_filing_start_source: dtrFilingStart
      ? (fd.get('dtr_filing_start_confirmed') === 'on' ? 'confirmed' : 'inferred')
      : null,
    supervisor_day_off: supDayOffValue,
    // DMC signatory (Group F1)
    dmc_signatory_name: (fd.get('dmc_signatory_name') as string)?.trim() || null,
    dmc_signatory_title: (fd.get('dmc_signatory_title') as string)?.trim() || null,
    dmc_signatory_email: (fd.get('dmc_signatory_email') as string)?.trim() || null,
    dmc_signatory_phone: normalizedDmcSignatoryPhone,
    // DDO email pause per-site override ('pause'→true, 'send'→false, else null=inherit)
    ddo_email_paused: ((): boolean | null => {
      const v = fd.get('ddo_email_paused') as string | null
      return v === 'pause' ? true : v === 'send' ? false : null
    })(),
    // DDO auto-email cadence per-site override ('on'→true, 'off'→false, else null=inherit)
    ddo_auto_email_enabled: ((): boolean | null => {
      const v = fd.get('ddo_auto_email_enabled') as string | null
      return v === 'on' ? true : v === 'off' ? false : null
    })(),
    ddo_email_day: parseEmailDayInput(fd.get('ddo_email_day') as string | null),
    // Main/sub grouping. The picker's hidden input is empty for "no main detachment"; a disabled checkbox posts nothing.
    parent_detachment_id: (fd.get('parent_detachment_id') as string | null)?.trim() || null,
    is_main_office: fd.get('is_main_office') === 'on',
  }
}

async function syncSupervisors(
  detachmentId: string,
  assigned: { employee_id: string; position: string | null; shift: string | null; promotion_order_label: string | null }[]
): Promise<{ ok: true } | { error: string; cause: unknown }> {
  const { createClient: cc } = await import('@/lib/supabase/server')
  const supabase = await cc()
  const valid = assigned.filter((a) => a.employee_id)
  // Atomic replace via RPC: the DELETE + re-INSERT run inside ONE transaction,
  // so a failed insert (a duplicate person hitting the (detachment_id,
  // employee_id) UNIQUE key, the SA-uniqueness trigger, an FK error, …) rolls
  // the DELETE back instead of silently wiping the roster — and the error is
  // returned to the caller instead of swallowed. The RPC also de-dupes by
  // employee_id so a repeated person can't fail the batch.
  // (Previously this was a DELETE followed by a SEPARATE, unchecked INSERT;
  // any insert error left every supervisor deleted while reporting success.)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).rpc('sync_detachment_supervisors', {
    p_detachment_id: detachmentId,
    p_rows: valid.map((a) => ({
      employee_id: a.employee_id,
      position: a.position,
      shift: a.shift,
      promotion_order_label: a.promotion_order_label,
    })),
  })
  if (error) return { error: `Could not save supervisor assignments: ${error.message}`, cause: error }
  return { ok: true }
}

// Start Date is a per-PERSON value on supervisor_profiles (NOT a
// detachment_supervisors column), so it's written here separately from
// syncSupervisors. Diff against the stored value and upsert only the rows that
// actually changed — keeps the supervisor_profiles audit clean on the common
// case where the detachment is saved without touching any start date. A partial
// upsert (employee_id + start_date) preserves the profile's other columns.
async function syncSupervisorStartDates(
  pairs: { employee_id: string; start_date: string | null }[],
): Promise<boolean> {
  const { createClient: cc } = await import('@/lib/supabase/server')
  const supabase = await cc()

  // Per-person value: dedupe to the last occurrence per employee.
  const byEmp = new Map<string, string | null>()
  for (const p of pairs) if (p.employee_id) byEmp.set(p.employee_id, p.start_date)
  const empIds = Array.from(byEmp.keys())
  if (empIds.length === 0) return true

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: existing, error: readError } = await (supabase as any)
    .from('supervisor_profiles')
    .select('employee_id, start_date')
    .in('employee_id', empIds)
  // Without the stored dates a cleared one would look unchanged and be reported as saved.
  if (readError) {
    console.error('[detachments] supervisor start dates were not saved', { error: readError })
    return false
  }
  const existingMap = new Map<string, string | null>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((existing ?? []) as any[]).map((r) => [r.employee_id as string, (r.start_date as string | null) ?? null]),
  )

  const changed = empIds.filter((id) => (existingMap.get(id) ?? null) !== (byEmp.get(id) ?? null))
  if (changed.length === 0) return true

  const { data: { user } } = await supabase.auth.getUser()
  const payload = changed.map((id) => ({
    employee_id: id,
    start_date: byEmp.get(id) ?? null,
    updated_at: new Date().toISOString(),
    updated_by: user?.id ?? null,
  }))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('supervisor_profiles')
    .upsert(payload, { onConflict: 'employee_id' })
  if (error) console.error('[detachments] supervisor start dates were not saved', { error })
  return !error
}

/** The Supervisors table's posted rows. */
function rosterFromForm(fd: FormData) {
  const [ids, positions, shifts, labels, startDates] = ['ids', 'positions', 'shifts', 'labels', 'start_dates']
    .map((k) => fd.getAll(`supervisor_${k}`).map(String))
  return ids
    .map((employee_id, i) => ({
      employee_id,
      position: positions[i] || null,
      shift: shifts[i] || null,
      promotion_order_label: labels[i]?.trim() || null,
      start_date: startDates[i]?.trim() || null,
    }))
    .filter((r) => r.employee_id)
}

/** Why a new detachment's roster must be refused before anything is written, or null. */
async function checkNewRoster(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  roster: ReturnType<typeof rosterFromForm>,
  required: boolean,
): Promise<string | null> {
  const ids = [...new Set(roster.map((r) => r.employee_id))]
  let people: { id: string; full_name: string | null; employee_type: string; status: string }[]
  try {
    people = await selectInChunksStrict(ids, (chunk) =>
      supabase.from('employees').select('id, full_name, employee_type, status').in('id', chunk))
    // Every id must come back: an error-less null or short reply would read as "nobody is out".
    const found = new Set(people.map((p) => p.id))
    if (ids.some((id) => !found.has(id))) throw new Error('Employee rows missing from the reply')
  } catch (e) {
    console.error('[createDetachment] could not check the picked supervisors', { error: e })
    return 'Supervisors tab: could not check the people you picked. Please try again.'
  }
  // #452, as on update: someone marked permanently out while the form was open must not be assigned.
  const departed = people.filter((p) => isPermanentOutStatus(p.status)).map((p) => p.full_name || 'One person')
  if (departed.length > 0) {
    return `Supervisors tab: ${departed.join(', ')} ${departed.length === 1 ? 'is' : 'are'} marked permanently out. Remove them from the list and save again.`
  }
  // The database allows one Security Assistant EMPLOYEE per detachment, whatever position they are given here.
  const types = new Map(people.map((p) => [p.id, p.employee_type]))
  return rosterProblem(roster.map((r) => ({ ...r, employee_type: types.get(r.employee_id) })), required)
}

/** The same write and hooks as createIdof. False = not saved: the detachment exists, so the caller must not return an error. */
async function saveFirstLine(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  args: {
    detachmentId: string
    detachmentName: string
    actorId: string
    line: { payload: Record<string, unknown>; answer: 'yes' | 'no' | null }
  },
): Promise<boolean> {
  const { detachmentId, detachmentName, actorId, line } = args
  try {
    const before = await snapshotStandards(supabase, detachmentId)
    const saved = await saveIdofViaRpc({ op: 'insert', detachmentId, idofId: null, actorId, payload: line.payload, answer: line.answer, expectSynthetic: null })
    if (!('id' in saved)) {
      console.error('[createDetachment] the first manhours line was not saved', { detachmentId })
      return false
    }
    afterIdofWrite(async () => {
      await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'create', detachmentName })
      await notifyAccountingAfterIdofWrite(supabase, { idofId: saved.id, detachmentId, detachmentName, op: 'create' })
    })
    return true
  } catch (e) {
    console.error('[createDetachment] the first manhours line was not saved', { detachmentId, error: e })
    return false
  }
}

/**
 * PR6d-1 (spec §5.1): find-or-create a client from a won inquiry's company name,
 * then bounce back to the prefill page with the chosen client_id preselected.
 * Find-or-create — matches an existing client (normalized-name) before inserting.
 * NOTE: there is no DB unique constraint on clients(name) (PR6d-1 is migration-
 * free), so a sub-second double-submit by two admins could still race to two
 * rows. Acceptable for this admin-only tool; a unique index is the proper future
 * fix. On insert failure we surface a non-destructive `client_error` flag.
 */
export async function createClientForInquiry(name: string, inquiryId: string): Promise<void> {
  await requireAdmin()
  // Role gate + the clients classification axis: a read-only-clients admin
  // passes requireAdmin() but must not mutate.
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const clean = (name ?? '').trim()
  if (!clean) redirect(`/dashboard/admin/clients/detachments/new?from_inquiry=${inquiryId}`)

  const { data: clients } = await (supabase as any).from('clients').select('id, name')
  const existing = matchClientByName((clients ?? []) as { id: string; name: string }[], clean)
  let clientId = existing?.id ?? null
  if (!clientId) {
    const { data: inserted, error } = await (supabase as any)
      .from('clients').insert({ name: clean }).select('id').single()
    if (error) {
      console.error('[createClientForInquiry] client insert failed', { error })
      // Non-destructive: bounce back with a flag so the banner can show a retry hint.
      redirect(`/dashboard/admin/clients/detachments/new?from_inquiry=${inquiryId}&client_error=1`)
    }
    clientId = inserted.id as string
  }
  redirect(`/dashboard/admin/clients/detachments/new?from_inquiry=${inquiryId}&client_id=${clientId}`)
}

export async function createDetachment(
  _prevState: DetachmentFormState,
  formData: FormData
): Promise<DetachmentFormState> {
  await requireAdmin()
  // Active admin with Clients edit: the first manhours line below is written as service_role.
  const gate = await requireAdminSectionEdit('clients', 'add detachments')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  // EagerUploader pre-uploads on selection; the finished URL arrives via the
  // hidden <input name="photo_url">. Empty string means no photo was selected.
  const preUploaded = (formData.get('photo_url') as string | null)?.trim()
  const photoUrl: string | undefined = preUploaded || undefined

  const parsed = parseFormData(formData)
  if ('_error' in parsed) return { error: parsed._error }
  const phoneError = validateDetachmentPhones(parsed)
  if (phoneError) return { error: phoneError }
  const payload = photoUrl ? { ...parsed, photo_url: photoUrl } : parsed

  // The McDo store-type gate runs before ANY write, in both directions.
  const storeType = await planStoreTypeChange(formData, payload.client_id)
  if ('error' in storeType) return { error: storeType.error }

  if (!['NCR', 'Luzon', 'Visayas', 'Mindanao'].includes(payload.area)) {
    return { error: 'Area must be NCR, Luzon, Visayas, or Mindanao' }
  }

  // The City combobox's proxy input is `required`, but a server action is its own
  // endpoint. The detachments write trigger stores the canonical spelling.
  if (!payload.city) return { error: 'City is required.' }

  // Every store needs a payroll batch: the DMC and payroll periods resolve through it.
  if (!payload.batch_id) return { error: BATCH_REQUIRED_ERROR }

  if (payload.min_years_experience != null &&
      (!Number.isFinite(payload.min_years_experience) || payload.min_years_experience < 0)) {
    return { error: 'Min. years experience must be a non-negative number.' }
  }

  // Runs BEFORE the geocode so a blocked submit doesn't spend a Google call.
  const dupError = await checkDuplicateName(supabase, formData, {
    name: payload.name, clientId: payload.client_id,
  })
  if (dupError) return { error: dupError }

  // Also BEFORE the geocode (like the duplicate-name check): an invalid date must not spend a Google Places call.
  // A terminated store needs its last day served; an active one never carries a termination date.
  if (payload.status === 'terminated') {
    const bad = validateTerminationDate(payload.end_date, { today: getRequestTodayPHT(), startDate: payload.start_date })
    if (bad) return { error: bad }
  } else {
    payload.end_date = null
  }

  // The first manhours line and the supervisors: refused here, before the geocode and before any write.
  const first = checkFirstLine(formData, { detachmentId: '', today: getRequestTodayPHT(), status: payload.status })
  if ('error' in first) return { error: first.error }
  const roster = rosterFromForm(formData)
  const rosterError = await checkNewRoster(supabase, roster, requiresInitialSetup(payload.status))
  if (rosterError) return { error: rosterError }

  // Auto-geocode on create — parity with updateDetachment (and the guard-home
  // geocode-on-create, #355). A fresh row is never manual, so no
  // locationFieldsChanged / non-manual guard is needed: always resolve. On
  // failure flag stale so the next batch geocode retries.
  {
    const p = payload as Record<string, unknown>
    const out = await resolveLocation({
      name: p.name as string,
      address_1: (p.address_1 as string | null) ?? null,
      city: (p.city as string | null) ?? null,
      area: (p.area as string | null) ?? null,
    })
    if (out.lat != null && out.lng != null) {
      p.latitude = out.lat; p.longitude = out.lng
      p.geocode_precision = out.precision; p.geocode_source = out.source
      p.geocoded_at = new Date().toISOString(); p.geocode_stale = false
      p.geocode_query = out.query
    } else {
      p.geocode_stale = true
    }
  }

  const { data: inserted, error } = await supabase
    .from('detachments').insert(payload as never).select('id').single()
  if (error || !inserted) {
    if (!error) return { error: 'Insert failed' }
    // Friendly copy for the termination trigger's messages; today's raw text for everything unrelated.
    const retired = retiredRefMessage(error)
    if (retired) return { error: retired }
    const mapped = mapTerminationDbError(error)
    return { error: mapped === TERMINATION_COPY.generic ? error.message : mapped }
  }

  const detachmentId = (inserted as { id: string }).id

  // The McDo store type goes in right after the post exists, before any best-effort step that can return early. Never an error on the New
  // form from here on (a resubmit would create a second post): a failure rides the redirect to the new post as a nudge.
  const storeTypeFailed = storeType.change ? (await applyStoreTypeChange(detachmentId, { change: storeType.change, reviewerId: storeType.reviewerId })) !== null : false

  // --- PR6d-1: website-inquiry conversion side-effects (best-effort) ---
  // Stamped here, immediately after the detachment row exists, so that a later
  // non-fatal step failing can never lose the conversion breadcrumb. The meta
  // stamp is idempotent (guarded by isInquiryConverted).
  const fromInquiry = (formData.get('from_inquiry') as string)?.trim() || null
  if (fromInquiry) {
    try {
      const { data: inq } = await (supabase as any)
        .from('website_inquiries')
        .select('id, meta')
        .eq('id', fromInquiry)
        .maybeSingle()
      if (inq) {
        if (!isInquiryConverted(inq.meta)) {
          const nextMeta = markInquiryConverted(inq.meta, {
            client_id: (formData.get('client_id') as string) || null,
            detachment_id: detachmentId,
            at: new Date().toISOString(),
            by: null,
          })
          await (supabase as any).from('website_inquiries').update({ meta: nextMeta }).eq('id', fromInquiry)
        }
      }
    } catch (e) {
      console.error('[createDetachment] inquiry conversion side-effect failed (non-fatal):', e)
    }
  }

  // From here on nothing returns an error: the detachment exists, and a resubmit would create a second one. Each step is
  // tried, and what did not save is said on the new detachment's page.
  const failed: CreateStep[] = []
  if (first.line && !(await saveFirstLine(supabase, { detachmentId, detachmentName: payload.name, actorId: gate.access.userId, line: first.line }))) {
    failed.push('idof_line')
  }
  if (roster.length > 0) {
    let assigned = false
    try {
      const supSync = await syncSupervisors(detachmentId, roster)
      if ('error' in supSync) console.error('[createDetachment] supervisors were not saved', { detachmentId, error: supSync.cause })
      else assigned = true
    } catch (e) {
      console.error('[createDetachment] supervisors were not saved', { detachmentId, error: e })
    }
    // A Start Date is the person's own, across every store: written only for people who were assigned.
    // Named even when every posted date is blank: a blank one is a cleared date.
    if (!assigned) {
      failed.push('supervisors', 'start_dates')
    } else {
      try {
        if (!(await syncSupervisorStartDates(roster))) failed.push('start_dates')
      } catch (e) {
        console.error('[createDetachment] supervisor start dates were not saved', { detachmentId, error: e })
        failed.push('start_dates')
      }
    }
  }
  try {
    await upsertScreeningCriteriaFromForm(formData, { detachmentId })
  } catch (e) {
    console.error('[createDetachment] screening criteria were not saved', { detachmentId, error: e })
    failed.push('screening')
  }

  const failedQuery = failedStepsQuery(failed, storeTypeFailed)
  const nudge = failedQuery ? null
    : shouldNudgeMissingRecipients({ status: parsed.status, client_email_recipients: parsed.client_email_recipients })
    ? 'no_recipients'
    : detachmentEmailCollidesWithClient({ email: parsed.email, client_email_recipients: parsed.client_email_recipients })
      ? 'email_collision'
      : null
  redirect(`/dashboard/admin/clients/detachments/${detachmentId}?created=1${failedQuery || (nudge ? `&nudge=${nudge}` : '')}`)
}

export async function updateDetachment(
  id: string,
  _prevState: DetachmentFormState,
  formData: FormData
): Promise<DetachmentFormState> {
  await requireAdmin()
  // RBAC v2: classification gate for the clients section.
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  // EagerUploader pre-uploads on selection; the finished URL arrives via the
  // hidden <input name="photo_url">. Empty string means no new photo —
  // leave photo_url unchanged by omitting it from the payload.
  const preUploaded = (formData.get('photo_url') as string | null)?.trim()
  const photoUrl: string | undefined = preUploaded || undefined

  const parsed = parseFormData(formData)
  if ('_error' in parsed) return { error: parsed._error }
  const payload = photoUrl ? { ...parsed, photo_url: photoUrl } : parsed

  // The McDo store-type gate runs before ANY write, in both directions (a clients-only editor forging Corporate is refused too).
  const storeType = await planStoreTypeChange(formData, payload.client_id)
  if ('error' in storeType) return { error: storeType.error }

  if (!['NCR', 'Luzon', 'Visayas', 'Mindanao'].includes(payload.area)) {
    return { error: 'Area must be NCR, Luzon, Visayas, or Mindanao' }
  }

  // The City combobox's proxy input is `required`, but a server action is its own
  // endpoint. The detachments write trigger stores the canonical spelling.
  if (!payload.city) return { error: 'City is required.' }

  if (payload.min_years_experience != null &&
      (!Number.isFinite(payload.min_years_experience) || payload.min_years_experience < 0)) {
    return { error: 'Min. years experience must be a non-negative number.' }
  }

  // Map View: if the address/name changed, the existing coordinates are no
  // longer trustworthy. Auto re-geocode (Places-first) inline so the map
  // self-heals without a manual batch run; if Google can't resolve it right
  // now, fall back to flagging stale so the next batch retries. Manual pins
  // stay locked (never auto-overwritten).
  //
  // We fetch ALL tracked form fields in one round-trip so the same snapshot
  // can be used for both the geocode check (below) and the per-field audit
  // diff (after the update). geocode_source is included for the geocode
  // check but is not part of UPDATE_TRACKED_KEYS (it's a system column).
  const preUpdateSelect = [...UPDATE_TRACKED_KEYS, 'geocode_source'].join(', ')
  const { data: currentData, error: currentError } = await (supabase as any)
    .from('detachments')
    .select(preUpdateSelect)
    .eq('id', id)
    .single()
  // Without the stored row there is no telling which unticked boxes to clear: stop before any decision or write.
  if (currentError || !currentData) {
    console.error('[updateDetachment] could not read the detachment before saving', { detachmentId: id, error: currentError })
    return { error: 'Could not read this detachment, so nothing was saved. Reload and try again.' }
  }
  // Use a typed view for the phone validator — it only needs two columns.
  const currentLoc = currentData as {
    contact_number: string | null
    dmc_signatory_phone: string | null
    geocode_source?: string
  } | null
  // Every store needs a payroll batch: the DMC and payroll periods resolve through it. A store that was created
  // without one (the IDOF import stub) may keep it empty until someone picks one — like the unchanged phones below,
  // an unchanged empty batch is grandfathered; a store that HAS a batch can never be cleared.
  const storedBatchId = (currentData as { batch_id?: string | null } | null)?.batch_id
  if (!payload.batch_id && storedBatchId !== null) return { error: BATCH_REQUIRED_ERROR }
  // Only reject phone values the admin actually entered/changed — a non-conforming
  // legacy value left untouched must not block an unrelated edit on this row.
  const phoneError = validateDetachmentPhones(parsed, currentLoc)
  if (phoneError) return { error: phoneError }

  // An unticked requirement box clears only a stored Yes. A stored No (or "same as client") stays: the column is left out of the write and,
  // because diffFields reads a missing key as null, out of the audit diff too.
  const unticked = (['iot_required', 'lady_guard_required'] as const).filter((k) => !parsed[k])
  const unsaid: string[] = unticked.filter((k) => (currentData as Record<string, unknown> | null)?.[k] !== true)
  const clearing = unticked.filter((k) => !unsaid.includes(k))
  for (const k of unsaid) delete (payload as Record<string, unknown>)[k]

  // Only guard a rename (or a re-parent onto another client). A row that already
  // collides with a sibling must stay editable — otherwise the two existing
  // Cabanatuan rows could never be touched again, including to fix them.
  const prevName = (currentData as { name?: string } | null)?.name ?? null
  const prevClientId = (currentData as { client_id?: string | null } | null)?.client_id ?? null
  if (payload.name !== prevName || payload.client_id !== prevClientId) {
    const dupError = await checkDuplicateName(supabase, formData, {
      name: payload.name, clientId: payload.client_id, excludeId: id,
    })
    if (dupError) return { error: dupError }
  }

  if (
    currentLoc && currentLoc.geocode_source !== 'manual' &&
    locationFieldsChanged(currentLoc as never, payload as never)
  ) {
    const p = payload as Record<string, unknown>
    const out = await resolveLocation({
      name: p.name as string,
      address_1: (p.address_1 as string | null) ?? null,
      city: (p.city as string | null) ?? null,
      area: (p.area as string | null) ?? null,
    })
    if (out.lat != null && out.lng != null) {
      p.latitude = out.lat; p.longitude = out.lng
      p.geocode_precision = out.precision; p.geocode_source = out.source
      p.geocoded_at = new Date().toISOString(); p.geocode_stale = false
      p.geocode_query = out.query
    } else {
      p.geocode_stale = true
    }
  }

  // Status + start date + termination date are saved TOGETHER through the lifecycle RPC (the DB trigger is the final
  // word on who may change them), guarded by what the user saw when the form loaded so a stale tab cannot overwrite
  // another admin's change. An edit that leaves all three as they were (e.g. a legacy undated terminated store)
  // never calls it and is never asked for a date.
  const today = getRequestTodayPHT()
  const lc = parseLifecycleForm(formData, currentData as { status: string; start_date: string | null; end_date: string | null } | null)
  const lcChanged = lifecycleChanged(lc)
  let committed: DetachmentFormState['lifecycle'] | null = null
  // Once the lifecycle is committed EVERY later response carries it, so the form's baseline moves with the database.
  // The McDo store type: once it is saved the form's baseline moves (so the next save is not read as stale); a failure is told after
  // every later step ran (they must not be skipped), appended to whatever else this save has to say.
  let storeTypeSaved: DetachmentFormState['storeType'] | null = null
  let storeTypeNote: string | null = null
  // People this save refused to put back on the roster: told on every later exit, error or not.
  let rosterNote: string | null = null
  const done = (r: DetachmentFormState): DetachmentFormState => {
    let out: DetachmentFormState = committed ? { ...r, lifecycle: committed } : r
    if (storeTypeSaved) out.storeType = storeTypeSaved
    if (storeTypeNote) {
      const { ok: _ok, warning: _w, ...rest } = out
      out = { ...rest, error: out.error ? `${out.error} ${storeTypeNote}` : storeTypeNote }
    }
    if (!rosterNote) return out
    if (out.error) return { ...out, error: `${out.error} ${rosterNote}` }
    return { ...out, warning: out.warning ? `${rosterNote} ${out.warning}` : rosterNote }
  }
  const reactivating = lcChanged && lc.initial.status === 'terminated' && !!lc.initial.endDate && lc.status !== 'terminated'
  // Every lifecycle check runs BEFORE anything is written, so a refused date leaves the link untouched too.
  if (lcChanged) {
    const becomingOrDated = lc.status === 'terminated' && (lc.initial.status !== 'terminated' || !!lc.initial.endDate || !!lc.endDate)
    if (becomingOrDated) {
      // "After today" is judged only when the date itself changed (the trigger does the same): a start-date-only
      // edit on a legacy row must not be refused over an end date it never touched.
      const bad = validateTerminationDate(lc.endDate, { today, startDate: lc.startDate, unchanged: lc.endDate === lc.initial.endDate })
      if (bad) return { error: bad }
    }
    if (reactivating) {
      const bad = validateReopen(lc.reopen, { endDate: lc.initial.endDate as string, today })
      if (bad) return { error: bad }
    }
  }

  // Main/sub link: its OWN step, BEFORE the lifecycle step (spec 5.3). Reactivating a sub and moving it under a live
  // main in one save only works in this order: the integrity trigger refuses a live sub whose main is not live.
  // It writes its own audit event the moment it commits, because the field-diff audit further down only runs after
  // every later write succeeded, and a link saved before a refused lifecycle step would otherwise go unaudited.
  let linkSaved = false
  {
    const cur = (currentData ?? {}) as { parent_detachment_id?: string | null; is_main_office?: boolean | null }
    const before = { parent_detachment_id: cur.parent_detachment_id ?? null, is_main_office: cur.is_main_office === true }
    const after = { parent_detachment_id: payload.parent_detachment_id, is_main_office: payload.is_main_office }
    const linkChanges = diffFields(before, after, LINK_KEYS)
    if (linkChanges.length > 0) {
      const { error: linkError } = await supabase.from('detachments').update(after as never).eq('id', id)
      if (linkError) return { error: mapTerminationDbError(linkError) }
      linkSaved = true
      try {
        await logAuditEvent({
          action: AUDIT_ACTIONS.detachment.update,
          resourceType: 'detachment',
          resourceId: id,
          metadata: { fields: linkChanges.map((c) => c.field), changes: linkChanges },
        })
      } catch (e) {
        if ((e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
        console.error('[audit] updateDetachment link audit failed (non-fatal):', e)
      }
    }
  }

  if (lcChanged) {
    const res = await saveDetachmentLifecycle(supabase as never, {
      id, status: lc.status, startDate: lc.startDate, endDate: lc.endDate,
      reopen: reactivating ? lc.reopen : null,
      expected: lc.initial,
    })
    // A refusal after the link saved must say so: the link is committed even though the status and dates are not.
    const afterLink = (msg: string) => (linkSaved ? `The main/sub link was saved, but the status and dates were not: ${msg}` : msg)
    if (!res.ok) return { error: afterLink(res.error) }
    if (res.outcome === 'stale') return { error: afterLink(TERMINATION_COPY.stale) }
    if (res.outcome === 'saved') committed = { status: lc.status, startDate: lc.startDate, endDate: lc.endDate }
  }
  // status / start_date / end_date were saved above (or are unchanged) — never write them here.
  // The link keys were saved by their own step above — never write them again here.
  const { status: _s, start_date: _sd, end_date: _ed, parent_detachment_id: _pd, is_main_office: _mo, ...rest } = payload as Record<string, unknown>
  // A batchless save (stored batch was null, see above) leaves the column out: writing null could erase a batch another admin assigned since the read.
  if (!payload.batch_id) delete rest.batch_id
  // A Yes is cleared only while it is still Yes: a No saved since the read (a sheet import) must survive. No row back = nothing written.
  let write = supabase.from('detachments').update(rest as never).eq('id', id)
  for (const k of clearing) write = write.eq(k, true)
  const { data: written, error: writeError } = clearing.length ? await write.select('id') : await write
  const stale = clearing.length > 0 && !written?.length ? { message: 'A requirement on this store was changed since — reload and try again.' } : null
  const error = writeError ?? stale
  if (error) {
    if (!committed && !linkSaved) return { error: retiredRefMessage(error) ?? error.message }
    // Partial save: name what committed. The lifecycle triple is handed back (done) so the form's hidden baseline moves
    // with it — otherwise the user's corrected retry would be refused as stale by their own successful status/date change.
    const parts = [linkSaved && 'main/sub link', committed && 'status and dates'].filter(Boolean) as string[]
    return done({ error: `The ${parts.join(' and ')} ${parts.length === 1 && parts[0] === 'main/sub link' ? 'was' : 'were'} saved, but the other changes were not: ${retiredRefMessage(error) ?? error.message}` })
  }

  // The McDo store type goes in right after the post write, before any best-effort step that can return early.
  if (storeType.change) {
    const why = await applyStoreTypeChange(id, { change: storeType.change, reviewerId: storeType.reviewerId })
    if (why) storeTypeNote = await storeTypeFailureText(supabase, id, why)
    else storeTypeSaved = { classification: storeType.change.to }
  }

  // Per-field audit history (best-effort — must never block the save).
  // Re-throw NEXT_REDIRECT so any redirect() further up the call stack still works.
  try {
    if (currentData) {
      // The lifecycle triple in the diff is what this save actually did: the committed triple when the RPC saved
      // it, otherwise what the database already held (the form's copy may be stale — another admin may have moved
      // it meanwhile — and an untouched triple must not be logged as a change this save never made).
      const cur = currentData as { status: string; start_date: string | null; end_date: string | null }
      const lifecycleAfter = committed
        ? { status: committed.status, start_date: committed.startDate, end_date: committed.endDate }
        : { status: cur.status, start_date: cur.start_date, end_date: cur.end_date }
      const changes = diffFields(
        currentData as Record<string, unknown>,
        { ...(payload as Record<string, unknown>), ...lifecycleAfter },
        FIELD_DIFF_KEYS.filter((k) => !unsaid.includes(k)),
      )
      if (changes.length > 0) {
        await logAuditEvent({
          action: AUDIT_ACTIONS.detachment.update,
          resourceType: 'detachment',
          resourceId: id,
          metadata: { fields: changes.map((c) => c.field), changes },
        })
      }
    }
  } catch (e) {
    if ((e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    console.error('[audit] updateDetachment field diff failed (non-fatal):', e)
  }

  // #3487: the Supervisors tab loads lazily and only its table posts the roster inputs, so a save that never
  // opened the tab (or whose load failed) carries no roster. The table also posts `supervisors_loaded` — even
  // with zero rows, so removing everyone still saves. Without the marker the roster is left untouched:
  // syncSupervisors is a wipe-and-replace and would delete every supervisor and SA of the post.
  let startDatesSaved = true
  if (formData.get('supervisors_loaded') === '1') {
    const ids = formData.getAll('supervisor_ids').map(String)
    const positions = formData.getAll('supervisor_positions').map(String)
    const shifts = formData.getAll('supervisor_shifts').map(String)
    const labels = formData.getAll('supervisor_labels').map(String)
    const startDates = formData.getAll('supervisor_start_dates').map(String)
    const assigned = ids
      .map((employee_id, i) => ({
        employee_id,
        position: positions[i] || null,
        shift: shifts[i] || null,
        promotion_order_label: labels[i]?.trim() || null,
      }))
      .filter((a) => a.employee_id)

    // Save-guard: the Supervisors tab hides permanent-out supervisors, so they are
    // absent from the posted set. syncSupervisors does an atomic wipe-and-replace,
    // which would delete their assignment (the "record" the Permanent-Out tab
    // relies on). Re-inject any current permanent-out assignment not already in the
    // posted set so the replace preserves it.
    const postedIds = new Set(assigned.map((a) => a.employee_id))
    const { data: currentSupRows, error: currentSupErr } = await (supabase as any)
      .from('detachment_supervisors')
      .select('employee_id, position, shift, promotion_order_label, employees!employee_id(status)')
      .eq('detachment_id', id)
    const rosterUnverified = 'Detachment details were saved, but the supervisor assignments could not be verified and were NOT changed. Please save again.'
    if (currentSupErr || !currentSupRows) {
      // Fail CLOSED: without this read we can't preserve hidden permanent-out
      // assignments, and syncSupervisors' wipe-and-replace would destroy them
      // irreversibly. Aborting is cheap — the admin just retries. The
      // detachment's own fields were already written above, so the message
      // must not claim the whole save failed (matches the screening-criteria
      // partial-save wording below).
      console.error('[updateDetachment] save-guard: failed to read current supervisors for permanent-out preservation:', currentSupErr)
      return done({ error: rosterUnverified })
    }

    // #452: someone marked permanently out while this form was open has lost their assignment (DB trigger), but the
    // stale form still posts them. Only people this save would ADD are checked: current assignments stay as they are.
    const currentIds = new Set((currentSupRows as any[]).map((r) => r.employee_id as string))
    const addedIds = [...new Set(assigned.map((a) => a.employee_id).filter((e) => !currentIds.has(e)))]
    const departed = new Map<string, string>()
    try {
      const addedRows = await selectInChunksStrict<any>(addedIds, (chunk) =>
        (supabase as any).from('employees').select('id, full_name, status').in('id', chunk))
      // Every id must come back: an error-less null or short reply would read as "nobody is out".
      const found = new Set(addedRows.map((r) => r.id))
      if (addedIds.some((e) => !found.has(e))) throw new Error('Employee rows missing from the reply')
      for (const r of addedRows) {
        if (isPermanentOutStatus(r.status)) departed.set(r.id, r.full_name || 'One person')
      }
    } catch (e) {
      console.error('[updateDetachment] save-guard: failed to read the status of newly added supervisors:', e)
      return done({ error: rosterUnverified })
    }
    if (departed.size > 0) {
      rosterNote = `${[...departed.values()].join(', ')} ${departed.size === 1 ? 'is' : 'are'} ${DEPARTED_SUPERVISOR_WARNING_TAIL}`
    }

    for (const r of (currentSupRows as any[])) {
      if (postedIds.has(r.employee_id)) continue
      if (!isPermanentOutStatus(r.employees?.status)) continue
      assigned.push({
        employee_id: r.employee_id,
        position: r.position ?? null,
        shift: r.shift ?? null,
        promotion_order_label: r.promotion_order_label ?? null,
      })
    }

    const supSync = await syncSupervisors(id, assigned.filter((a) => !departed.has(a.employee_id)))
    if ('error' in supSync) return done({ error: supSync.error })
    // A stale form must not overwrite a departed person's profile start date either.
    startDatesSaved = await syncSupervisorStartDates(
      ids.map((employee_id, i) => ({ employee_id, start_date: startDates[i]?.trim() || null }))
        .filter((p) => p.employee_id && !departed.has(p.employee_id)),
    )
  }

  try {
    await upsertScreeningCriteriaFromForm(formData, { detachmentId: id })
  } catch (e) {
    return done({ error: `Detachment saved, but screening criteria could not be saved: ${e instanceof Error ? e.message : 'unknown error'}` })
  }

  // Revalidate ONLY the list (kept fresh for when the user navigates back).
  // Deliberately do NOT revalidate this detachment's own page: it's a dynamic
  // route (re-rendered fresh on every visit anyway), and revalidating the
  // current route refreshes the form subtree, which resets useActionState and
  // wipes the `{ ok }` result before the "Saved ✓" banner can render. The
  // client form already reflects the user's edits, so staying put + the banner
  // is the desired "saved, stay on page" UX.
  revalidatePath(LIST_PATH)
  // Told after the other steps have run. An error, not a warning: the form's warning banner points at the email fields.
  if (!startDatesSaved) return done({ error: "Detachment saved, but the supervisors' Start Dates could not be saved. Please save again." })
  if (shouldNudgeMissingRecipients({ status: parsed.status, client_email_recipients: parsed.client_email_recipients }))
    return done({ ok: true, warning: MISSING_RECIPIENTS_NUDGE })
  if (detachmentEmailCollidesWithClient({ email: parsed.email, client_email_recipients: parsed.client_email_recipients }))
    return done({ ok: true, warning: EMAIL_COLLISION_WARNING })
  return done({ ok: true })
}

export type DeleteDetachmentResult =
  | { ok: true }
  | { ok: false; error: string; blockers?: DeleteBlocker[] }

export async function deleteDetachment(id: string): Promise<DeleteDetachmentResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { ok: false, error: gate.error }
  const supabase = await createClient()
  const { data: before } = await supabase
    .from('detachments')
    .select('name, status')
    .eq('id', id)
    .maybeSingle<{ name: string | null; status: string | null }>()
  const label = before?.name ?? 'This detachment'

  // Pre-flight: a detachment with ANY dependent rows must be retired via
  // status = 'terminated', not destroyed. A hard DELETE would CASCADE-wipe
  // DAR / IDOF / inspection / supervisor history and NULL the detachment off
  // employees + sound-offs + movements. Only a truly empty, never-used
  // detachment is deletable. `detachment_dependents` (SECURITY DEFINER, built
  // dynamically over the FK catalog) reports every child table with rows.
  //
  // Service-role client: the RPC does no identity check of its own and no
  // longer carries the `authenticated` EXECUTE grant, so a signed-in guard
  // can't POST /rest/v1/rpc/detachment_dependents to enumerate the schema's
  // FK graph and row counts. The requireAdmin() + requireSectionEdit('clients')
  // gates at the top of this action are the authorization.
  const { data: deps, error: depErr } = await (createAdminClient() as unknown as {
    rpc: (fn: string, args: Record<string, unknown>) => Promise<{
      data: { referencing_table: string; row_count: number }[] | null
      error: { message: string } | null
    }>
  }).rpc('detachment_dependents', { p_id: id })
  if (depErr) return { ok: false, error: depErr.message }
  // The two dismissal ledgers cascade away with the row (see CASCADE_LEDGER_TABLES): they never block.
  const blockers: DeleteBlocker[] = withoutCascadeLedgers((deps ?? [])
    .map((d) => ({ table: d.referencing_table, count: Number(d.row_count) })))
  if (shouldBlockDelete(blockers)) {
    return {
      ok: false,
      error: `“${label}” has operational records and can’t be deleted. Set it to Terminated instead to retire it while keeping its history.`,
      blockers,
    }
  }

  // Chain .select() so we learn the actual rows removed — if RLS silently
  // filters the DELETE to 0 rows, Supabase returns no error, and we must not
  // report a fake success.
  const { data: deleted, error } = await supabase
    .from('detachments')
    .delete()
    .eq('id', id)
    .select('id')
  if (error) return { ok: false, error: error.message }
  if (!deleted || deleted.length === 0) {
    return {
      ok: false,
      error: 'Delete was blocked — you may not have permission, or the detachment no longer exists.',
    }
  }
  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.delete,
    resourceType: 'detachment',
    resourceId: id,
    metadata: { name: before?.name ?? null, status: before?.status ?? null },
  })
  // No revalidatePath: the only caller (DetachmentRowActions) router.refresh()es on success (one render per click).
  return { ok: true }
}

// Single-store status change (list pill, row menu). Gate denial THROWS (callers' contract); validation and DB
// problems come back as { ok: false } — Next sanitizes thrown messages in production.
export async function updateDetachmentStatus(
  id: string,
  status: string,
  opts: { endDate?: string | null; reopen?: ReopenChoice | null; expectedStatus?: string | null } = {},
): Promise<{ ok: true; undoToken: string | null } | { ok: false; error: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  if (!['operational', 'single_post', 'terminated'].includes(status)) return { ok: false, error: `Invalid status: ${status}` }
  if (status === 'terminated') {
    const bad = validateTerminationDate(opts.endDate, { today: getRequestTodayPHT() })
    if (bad) return { ok: false, error: bad }
  }
  const supabase = await createClient()
  const res = await setDetachmentStatus(supabase as never, {
    ids: [id], status: status as DetachmentStatus,
    endDate: status === 'terminated' ? opts.endDate ?? null : null,
    reopen: status === 'terminated' ? null : opts.reopen ?? null,
    expectedStatus: opts.expectedStatus ?? null,
  })
  if (!res.ok) return res
  if (res.stale > 0) return { ok: false, error: TERMINATION_COPY.stale }
  // Nothing changed, nothing unchanged, nothing stale: the row is invisible (RLS) or gone — never report success.
  if (res.changed + res.unchanged + res.stale === 0) return { ok: false, error: 'Store not found.' }
  if (res.changed === 0) return { ok: true, undoToken: null }
  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.status_update,
    resourceType: 'detachment',
    resourceId: id,
    metadata: { from: opts.expectedStatus ?? null, to: status, end_date: opts.endDate ?? null, reopen: opts.reopen ?? null, batch_id: res.batchId },
  })
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, undoToken: makeStatusUndoToken(res.batchId) }
}
