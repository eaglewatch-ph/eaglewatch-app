// What "Add Detachment" requires besides the detachment's own fields: the first Authorized Manhours line and at least one
// supervisor. Client-safe and pure, shared by the create form and createDetachment (a server action is its own endpoint).
import { parseIdofForm, parseAutoCloseAnswer } from '../[id]/idofs/parse-idof-form'
import { validateIdof } from '../[id]/idofs/validate-idof'
import { shouldAskAutoClose } from '../[id]/idofs/auto-close-ask'

/** A store created as Terminated is a historical record: it needs neither. */
export function requiresInitialSetup(status: string | null | undefined): boolean {
  return status === 'operational' || status === 'single_post'
}

/** The line's inputs are prefixed: start_date, end_date and remarks would collide with the detachment's own fields. */
export const FIRST_LINE_PREFIX = 'first_line_'

export const COUNT_FIELDS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
  .flatMap((d) => [`${d}_ds_count`, `${d}_ns_count`])

/** The create form's line fields under the names parseIdofForm reads. The first line is always an increase. */
export function firstLineFormData(fd: FormData): FormData {
  const out = new FormData()
  for (const [key, value] of fd.entries()) {
    if (key.startsWith(FIRST_LINE_PREFIX)) out.append(key.slice(FIRST_LINE_PREFIX.length), value)
  }
  out.set('request_type', 'increase')
  return out
}

/** `line: null` = nothing to save (not required, and no guard counts entered). */
export function checkFirstLine(
  fd: FormData,
  opts: { detachmentId: string; today: string; status: string },
) {
  const fail = (problem: string) => ({ error: `Authorized Manhours tab: ${problem}` })
  const form = firstLineFormData(fd)
  const counts = COUNT_FIELDS.map((name) => Number(form.get(name) || 0))
  if (counts.some((n) => !Number.isInteger(n) || n < 0)) return fail('guard counts must be whole numbers, 0 or more.')
  if (!counts.some((n) => n > 0)) {
    return requiresInitialSetup(opts.status) ? fail('enter at least one guard count above 0.') : { line: null }
  }
  const parsed = parseIdofForm(form, opts.detachmentId, opts.today)
  if (parsed.post_type !== 'permanent' && parsed.post_type !== 'temporary') return fail('choose a Post Type.')
  // Validate the RAW start_date: parseIdofForm falls a blank one back to today.
  const invalid = validateIdof({ ...parsed, start_date: form.get('start_date') as string | null }, { mode: 'create' })
  if (invalid) return fail(invalid.error)
  const answer = parseAutoCloseAnswer(form)
  const asks = shouldAskAutoClose({ ledger: [], editingId: null, postType: parsed.post_type, endDate: parsed.end_date, storeStatus: opts.status })
  if (asks && !answer) return fail('choose whether to close the store automatically when this line ends.')
  return { line: { payload: { ...parsed, post_assignment: parsed.post_assignment || 'General', photo_urls: [] as string[] }, answer } }
}

export interface RosterRow {
  employee_id: string
  position: string | null
  promotion_order_label?: string | null
  employee_type?: string | null
}

/** Why this roster cannot be saved with a new detachment, or null. Covers what the database would refuse after the insert
 *  (a second Security Assistant employee, a repeated Promotion Order label), so it is refused before anything is written. */
export function rosterProblem(rows: readonly RosterRow[], required: boolean): string | null {
  const picked = rows.filter((r) => r.employee_id)
  const fail = (problem: string) => `Supervisors tab: ${problem}`
  if (required && picked.length === 0) return fail('add at least one supervisor or Security Assistant.')
  if (required && picked.some((r) => !r.position)) return fail('choose a position for every person.')
  if (new Set(picked.map((r) => r.employee_id)).size !== picked.length) return fail('the same person is listed twice.')
  if (picked.filter((r) => r.employee_type === 'sa').length > 1) {
    return fail('a detachment can have only one Security Assistant. Remove one of them.')
  }
  const labels = picked.map((r) => r.promotion_order_label?.trim()).filter(Boolean)
  if (new Set(labels).size !== labels.length) return fail('two people have the same Promotion Order Label.')
  return null
}
