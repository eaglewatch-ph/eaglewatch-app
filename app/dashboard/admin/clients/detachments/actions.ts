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
import { changedScreeningColumns, parseScreeningForm } from '@/lib/screening/form'
import { changedColumns, readOpenedFormValues } from '@/lib/detachments/opened-values'
import { SUPERVISOR_DAY_OFF_VALUES } from '@/types/master-lists'
import { matchClientByName } from '@/lib/website-leads/client-match'
import { markInquiryConverted, isInquiryConverted } from '@/lib/website-leads/conversion'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isValidPhPhone, normalizePhPhone } from '@/lib/detachments/phone'
import { shouldNudgeMissingRecipients, MISSING_RECIPIENTS_NUDGE, detachmentEmailCollidesWithClient, EMAIL_COLLISION_WARNING } from '@/lib/detachments/remediation'
import { diffFields } from '@/lib/detachments/diff-fields'
import { REQUIREMENT_COLUMNS, REQUIREMENT_UNITS, changedRequirementUnits, type RequirementValues } from '@/lib/client-requirements/fields'
import { parseRequirementValues, readOpenedRequirements, readRequirementValues } from '@/lib/client-requirements/parse'
import { toRequirementValues } from '@/lib/client-requirements/resolve'
import { shouldBlockDelete, withoutCascadeLedgers, type DeleteBlocker } from '@/lib/detachments/delete-guard'
import { duplicateBlockError, loadNameCandidates } from '@/lib/detachments/similar-names'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { withDeadlockRetry } from '@/lib/dar/db-error'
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
  'primary_contact', 'ojt_days', 'min_years_experience', 'client_email_recipients',
  'remarks', 'timekeeping_mode', 'md_bdo_pattern', 'dar_submit_deadline_minutes',
  'dtr_filing_start_date', 'dtr_filing_start_source',
  'dmc_signatory_name', 'dmc_signatory_title',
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
const OUT_OF_DATE_ERROR = 'This page is out of date. Reload it and save again.'
// An update that matches no row returns no error.
const NOT_UPDATED_ERROR = 'The detachment was not updated: it may have been removed, or your access changed. Reload and try again.'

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
    // The client-requirement columns, unchecked: parseRequirementValues judges the ones a save writes. NULL = same as the client.
    ...readRequirementValues((column) => fd.get(column)),
    primary_contact: (fd.get('primary_contact') as string)?.trim() || null,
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
  // A deadlock (40P01) rolled the whole save back, so the one call is repeated.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await withDeadlockRetry(async () => await (supabase as any).rpc('sync_detachment_supervisors', {
    p_detachment_id: detachmentId,
    p_rows: valid.map((a) => ({
      employee_id: a.employee_id,
      position: a.position,
      shift: a.shift,
      promotion_order_label: a.promotion_order_label,
    })),
  }), { label: 'detachment-first-supervisors', deadlockOnly: true })
  if (error) return { error: `Could not save supervisor assignments: ${error.message}`, cause: error }
  return { ok: true }
}

// "Supervisor since" (the form's Start Date) is one date per person, across every store, so it is written apart from the
// roster. Each date goes with the one the form showed, so a date set elsewhere meanwhile is not overwritten; a blank date
// is not sent and never clears one that is on file.
async function syncSupervisorStartDates(
  roster: { employee_id: string; start_date: string | null; since_expected: string | null }[],
): Promise<boolean> {
  const byEmp = new Map(roster
    .filter((r) => r.start_date && r.start_date !== r.since_expected)
    .map((r) => [r.employee_id, { employee_id: r.employee_id, expected: r.since_expected, date: r.start_date }]))
  if (byEmp.size === 0) return true
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('set_supervisor_since', { p_rows: [...byEmp.values()] })
  const results = (Array.isArray(data) ? data : []) as { result?: string }[]
  const saved = !error && results.length === byEmp.size && results.every((r) => r.result === 'saved')
  if (!saved) console.error('[detachments] supervisor start dates were not saved', { error })
  return saved
}

/** The Supervisors table's posted rows. */
function rosterFromForm(fd: FormData) {
  const [ids, positions, shifts, labels, startDates, shownDates] = ['ids', 'positions', 'shifts', 'labels', 'start_dates', 'since_expected']
    .map((k) => fd.getAll(`supervisor_${k}`).map(String))
  return ids
    .map((employee_id, i) => ({
      employee_id,
      position: positions[i] || null,
      shift: shifts[i] || null,
      promotion_order_label: labels[i]?.trim() || null,
      start_date: startDates[i]?.trim() || null,
      since_expected: shownDates[i]?.trim() || null,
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
  // One Security Assistant per detachment: by employee type, whatever position they are given here, or by position.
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

  const requirements = parseRequirementValues(formData)
  if ('error' in requirements) return { error: requirements.error }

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
  // Supervisors are saved per person on their tab. A form that still posts a roster was opened before that: nothing of it is saved.
  if (formData.get('supervisors_loaded') !== null) return { error: 'This page is out of date. Nothing was saved. Reload the page and try again.' }
  const supabase = await createClient()

  // Before anything: without the values the form opened with, a blank field cannot be told from an untouched one.
  const opened = readOpenedRequirements(formData)
  const openedForm = readOpenedFormValues(formData)
  if (!opened || !openedForm) return { error: OUT_OF_DATE_ERROR }

  // EagerUploader pre-uploads on selection; the finished URL arrives via the
  // hidden <input name="photo_url">. Empty string means no new photo, and a URL
  // this form already saved is not new either (the uploader keeps it) —
  // leave photo_url unchanged by omitting it from the payload.
  const preUploaded = (formData.get('photo_url') as string | null)?.trim()
  const photoUrl: string | undefined = preUploaded && preUploaded !== openedForm.get('photo_url') ? preUploaded : undefined

  const parsed = parseFormData(formData)
  if ('_error' in parsed) return { error: parsed._error }
  const openedParsed = parseFormData(openedForm)
  if ('_error' in openedParsed) return { error: OUT_OF_DATE_ERROR }

  // We fetch ALL tracked form fields in one round-trip so the same snapshot serves every check below, the geocode
  // decision and the per-field audit diff (after the update). geocode_source is included for the geocode check but is
  // not part of UPDATE_TRACKED_KEYS (it's a system column).
  const preUpdateSelect = [...UPDATE_TRACKED_KEYS, 'geocode_source'].join(', ')
  // The stored contact fields are read by the server, after requireAdmin() and the Clients edit gate above.
  const { data: currentData, error: currentError } = await (createAdminClient() as any)
    .from('detachments')
    .select(preUpdateSelect)
    .eq('id', id)
    .single()
  // Without the stored row there is no telling what this save changes: stop before any decision or write.
  if (currentError || !currentData) {
    console.error('[updateDetachment] could not read the detachment before saving', { detachmentId: id, error: currentError })
    return { error: 'Could not read this detachment, so nothing was saved. Reload and try again.' }
  }
  const current = currentData as Record<string, unknown>

  // Only what the editor changed is written (another editor's newer value in an untouched field stays), and every
  // decision below judges the stored row with those changes over it. The requirement fields go by their own units.
  const changed = changedColumns(openedParsed, parsed)
  const changedUnits = changedRequirementUnits(opened, readRequirementValues((column) => formData.get(column)))
  const changes: Record<string, unknown> = Object.fromEntries(
    [...changed, ...REQUIREMENT_UNITS.filter((u) => changedUnits.includes(u.id)).flatMap((u) => u.columns)]
      .map((column) => [column, (parsed as Record<string, unknown>)[column]]),
  )
  if (photoUrl) changes.photo_url = photoUrl
  const payload = { ...current, ...changes } as unknown as typeof parsed & Record<string, unknown>

  // The McDo store-type gate runs before ANY write, in both directions (a clients-only editor forging Corporate is refused too).
  const storeType = await planStoreTypeChange(formData, payload.client_id ?? null)
  if ('error' in storeType) return { error: storeType.error }

  if (!['NCR', 'Luzon', 'Visayas', 'Mindanao'].includes(payload.area)) {
    return { error: 'Area must be NCR, Luzon, Visayas, or Mindanao' }
  }

  // The City combobox's proxy input is `required`, but a server action is its own
  // endpoint. The detachments write trigger stores the canonical spelling.
  if (!payload.city) return { error: 'City is required.' }

  // Only the requirement units the editor changed are checked, written and audited: a stored value nobody touched (even an
  // out-of-range one) is left alone, and a form opened before another editor's change cannot undo it.
  const requirements = parseRequirementValues(formData, changedUnits)
  if ('error' in requirements) return { error: requirements.error }

  // Use a typed view for the phone validator — it only needs two columns.
  const currentLoc = current as {
    contact_number: string | null
    dmc_signatory_phone: string | null
    geocode_source?: string
  } | null
  // Every store needs a payroll batch: the DMC and payroll periods resolve through it. A store that was created
  // without one (the IDOF import stub) may keep it empty until someone picks one — like the unchanged phones below,
  // an unchanged empty batch is grandfathered; a store that HAS a batch can never be cleared.
  const storedBatchId = current.batch_id
  if (!payload.batch_id && storedBatchId !== null) return { error: BATCH_REQUIRED_ERROR }
  // Only reject phone values the admin actually entered/changed — a non-conforming
  // legacy value left untouched must not block an unrelated edit on this row.
  const phoneError = validateDetachmentPhones(payload, currentLoc)
  if (phoneError) return { error: phoneError }

  // Only guard a rename (or a re-parent onto another client). A row that already
  // collides with a sibling must stay editable — otherwise the two existing
  // Cabanatuan rows could never be touched again, including to fix them.
  const prevName = current.name ?? null
  const prevClientId = current.client_id ?? null
  if (payload.name !== prevName || (payload.client_id ?? null) !== prevClientId) {
    const dupError = await checkDuplicateName(supabase, formData, {
      name: payload.name, clientId: payload.client_id, excludeId: id,
    })
    if (dupError) return { error: dupError }
  }

  // Map View: if the address/name changed, the existing coordinates are no
  // longer trustworthy. Auto re-geocode (Places-first) inline so the map
  // self-heals without a manual batch run; if Google can't resolve it right
  // now, fall back to flagging stale so the next batch retries. Manual pins
  // stay locked (never auto-overwritten).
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
    const geocoded = out.lat != null && out.lng != null
      ? {
          latitude: out.lat, longitude: out.lng, geocode_precision: out.precision, geocode_source: out.source,
          geocoded_at: new Date().toISOString(), geocode_stale: false, geocode_query: out.query,
        }
      : { geocode_stale: true }
    Object.assign(p, geocoded)
    Object.assign(changes, geocoded)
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
  // The requirement values the row stores, once any part of this save wrote it: the form's "opened with" moves to them.
  let storedRequirements: RequirementValues | null = null
  // The other columns this save committed: the form's "opened with" moves for those only.
  const saved = new Set<string>()
  const done = (r: DetachmentFormState): DetachmentFormState => {
    let out: DetachmentFormState = committed ? { ...r, lifecycle: committed } : r
    if (storedRequirements) out = { ...out, requirements: storedRequirements }
    if (saved.size > 0) out = { ...out, saved: [...saved] }
    if (storeTypeSaved) out.storeType = storeTypeSaved
    if (storeTypeNote) {
      const { ok: _ok, warning: _w, ...rest } = out
      out = { ...rest, error: out.error ? `${out.error} ${storeTypeNote}` : storeTypeNote }
    }
    return out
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
    const linkOf = (r: Record<string, unknown>) => ({ parent_detachment_id: r.parent_detachment_id ?? null, is_main_office: r.is_main_office === true })
    const before = linkOf(current)
    const after = linkOf(payload)
    const linkChanges = diffFields(before, after, LINK_KEYS)
    if (linkChanges.length > 0) {
      const link = Object.fromEntries(linkChanges.map((c) => [c.field, c.after]))
      const { data: linked, error: linkError } = await supabase.from('detachments').update(link as never).eq('id', id).select('id')
      if (linkError) return { error: mapTerminationDbError(linkError) }
      if (!linked?.length) return { error: NOT_UPDATED_ERROR }
      linkSaved = true
      for (const c of linkChanges) saved.add(c.field)
      storedRequirements = toRequirementValues(currentData as Record<string, unknown>)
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
    if (!res.ok) return done({ error: afterLink(res.error) })
    if (res.outcome === 'stale') return done({ error: afterLink(TERMINATION_COPY.stale) })
    if (res.outcome === 'saved') {
      committed = { status: lc.status, startDate: lc.startDate, endDate: lc.endDate }
      storedRequirements = toRequirementValues(currentData as Record<string, unknown>)
    }
  }
  // `changes` never holds status / start_date / end_date (saved above) or the supervisor day-off (its own action on the
  // Supervisors tab; only Add Detachment writes it with the form). The link keys were saved by their own step above —
  // never write them again here.
  const { parent_detachment_id: _pd, is_main_office: _mo, ...rest } = changes
  // A batchless save (stored batch was null, see above) leaves the column out: writing null could erase a batch another admin assigned since the read.
  if (!payload.batch_id) delete rest.batch_id
  // Nothing left to write: no update. The row comes back as stored (the uniform trigger may re-spell a label).
  const { data: written, error: writeError } = Object.keys(rest).length === 0
    ? { data: [current], error: null }
    : await supabase.from('detachments').update(rest as never).eq('id', id).select(REQUIREMENT_COLUMNS.join(', '))
  const row = (written as unknown as Record<string, unknown>[] | null)?.[0]
  const error = writeError ?? (row ? null : { message: NOT_UPDATED_ERROR })
  if (error) {
    if (!committed && !linkSaved) return { error: retiredRefMessage(error) ?? error.message }
    // Partial save: name what committed. The lifecycle triple is handed back (done) so the form's hidden baseline moves
    // with it — otherwise the user's corrected retry would be refused as stale by their own successful status/date change.
    const parts = [linkSaved && 'main/sub link', committed && 'status and dates'].filter(Boolean) as string[]
    return done({ error: `The ${parts.join(' and ')} ${parts.length === 1 && parts[0] === 'main/sub link' ? 'was' : 'were'} saved, but the other changes were not: ${retiredRefMessage(error) ?? error.message}` })
  }

  if (row) storedRequirements = toRequirementValues(row)
  for (const column of changed) saved.add(column)
  if (photoUrl) saved.add('photo_url')

  // The McDo store type goes in right after the post write, before any best-effort step that can return early.
  if (storeType.change) {
    const why = await applyStoreTypeChange(id, { change: storeType.change, reviewerId: storeType.reviewerId })
    if (why) storeTypeNote = await storeTypeFailureText(supabase, id, why)
    else storeTypeSaved = { classification: storeType.change.to }
  } else if (payload.client_id !== MCDO_CLIENT_ID && parsed.client_id === MCDO_CLIENT_ID && resolveStoreTypeChange(formData).change) {
    // This form still shows McDonald's, but another editor moved the post to another company: say what was left out.
    storeTypeNote = 'Post saved, but the McDo store type was not changed: the post moved to another company since you opened the form. Reload to see it.'
  }

  // The lifecycle triple as it stands after this save: the committed one when the RPC saved it, otherwise what the
  // database already held (the form's copy may be stale — another admin may have moved it meanwhile — and an untouched
  // triple must not be logged as a change this save never made).
  const cur = currentData as { status: string; start_date: string | null; end_date: string | null }
  const lifecycleAfter = committed
    ? { status: committed.status, start_date: committed.startDate, end_date: committed.endDate }
    : { status: cur.status, start_date: cur.start_date, end_date: cur.end_date }

  // Per-field audit history (best-effort — must never block the save).
  // Re-throw NEXT_REDIRECT so any redirect() further up the call stack still works.
  try {
    const diff = diffFields(current, { ...payload, ...lifecycleAfter }, FIELD_DIFF_KEYS)
    if (diff.length > 0) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.detachment.update,
        resourceType: 'detachment',
        resourceId: id,
        metadata: { fields: diff.map((c) => c.field), changes: diff },
      })
    }
  } catch (e) {
    if ((e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    console.error('[audit] updateDetachment field diff failed (non-fatal):', e)
  }

  try {
    const screeningOpened = parseScreeningForm(openedForm)
    await upsertScreeningCriteriaFromForm(formData, { detachmentId: id }, screeningOpened)
    for (const column of changedScreeningColumns(screeningOpened, parseScreeningForm(formData))) saved.add(column)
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
  if (shouldNudgeMissingRecipients({ status: lifecycleAfter.status, client_email_recipients: payload.client_email_recipients }))
    return done({ ok: true, warning: MISSING_RECIPIENTS_NUDGE })
  if (detachmentEmailCollidesWithClient({ email: payload.email, client_email_recipients: payload.client_email_recipients }))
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
