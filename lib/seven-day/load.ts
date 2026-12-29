// Readers of the 7th-day duty feature. Server-only, and NOT 'use server': the pages and loaders that call them gate the viewer first (the page calls
// requireSectionViewPage('reports-sa'), the way every report page does). What a viewer may SEE is decided in the database: the seven_day_* read
// functions are SECURITY INVOKER, so the RLS of the seven_day tables applies to this session client.
//
// A failed read is an `{ error }`, never an empty list (an empty queue must not hide a load failure). The names the database does not return
// (detachment, submitter, decider) are looked up here, best effort: a name that cannot be read is null and the screen shows a dash.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sevenDayDb } from './db'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { isUuid } from '@/lib/uuid'
import { loadFailedText } from '@/lib/ui/failure-text'
import { APPROVAL_CLIENTS, approvalKey, mergeApprovals, type ApprovalClientRead, type SevenDayApprovalList } from './approvals'
import type {
  SevenDayAdvance,
  SevenDayClientKind,
  SevenDayControlStatus,
  SevenDayDecision,
  SevenDayGroup,
  SevenDayLoadResult,
  SevenDayLookupKey,
  SevenDayLookupRow,
  SevenDayOpenList,
  SevenDayPage,
  SevenDayPageInput,
  SevenDaySubmission,
} from './types'

export const SEVEN_DAY_LOOKUP_CHUNK = 500
const DEFAULT_LIMIT = 25
const SEARCH_MAX = 200
export const APPROVALS_PAGE_SIZE = 100
/** Per client: 1,000 streaks waiting at once is far past anything real, so the loop stops there and says the list is cut. */
export const APPROVALS_MAX_PAGES = 10
/** Passes over a list of several pages before giving up on two equal ones. */
const APPROVALS_MAX_PASSES = 4

const loadError = (what: string) => ({ error: loadFailedText(what) })

function rethrowControlFlow(e: unknown): void {
  if (isNextControlFlowError(e)) throw e
}

type Supa = Awaited<ReturnType<typeof createClient>>

// ---------------------------------------------------------------------------------------------------------------------------------
// names
// ---------------------------------------------------------------------------------------------------------------------------------

type NameRow = { id: string; name: string | null }
type NameRead = PromiseLike<{ data: NameRow[] | null; error: unknown }>

async function nameMap(ids: string[], read: (chunk: string[]) => NameRead): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (ids.length === 0) return out
  try {
    const rows = await selectInChunksStrict<NameRow>(ids, read)
    for (const r of rows) if (r.name) out.set(r.id, r.name)
  } catch {
    // Names are display-only: a failed lookup leaves them null rather than failing the page.
  }
  return out
}

/** Add `detachment_name`, `submitted_by_name` and `decided_by_name` to every day / submission / decision in the groups and advance requests (in place; they are fresh JSON). */
async function attachNames(supabase: Supa, groups: SevenDayGroup[], advance: SevenDayAdvance[]): Promise<void> {
  const submissions: SevenDaySubmission[] = []
  const decisions: SevenDayDecision[] = []
  const detachmentIds = new Set<string>()
  const addSub = (s: SevenDaySubmission | null) => { if (s) submissions.push(s) }
  const addDec = (d: SevenDayDecision | null) => { if (d) decisions.push(d) }
  for (const g of groups) {
    for (const day of g.days) {
      detachmentIds.add(day.detachment_id)
      addSub(day.current_submission)
      addDec(day.current_decision)
      for (const l of day.links) { addSub(l.submission); addDec(l.decision) }
    }
  }
  for (const a of advance) { addSub(a.current_submission); addDec(a.current_decision) }

  // A person with an employee row is named from it; an admin login linked to no employee from the profile.
  const employeeIds = new Set<string>()
  const loginIds = new Set<string>()
  for (const s of submissions) { if (s.submitted_by_employee) employeeIds.add(s.submitted_by_employee); else loginIds.add(s.submitted_by_login) }
  for (const d of decisions) { if (d.decided_by_employee) employeeIds.add(d.decided_by_employee); else loginIds.add(d.decided_by_login) }

  const [detachments, employees, logins] = await Promise.all([
    nameMap([...detachmentIds], (c) => supabase.from('detachments').select('id, name').in('id', c) as unknown as NameRead),
    nameMap([...employeeIds], (c) => supabase.from('employees').select('id, name:full_name').in('id', c) as unknown as NameRead),
    nameMap([...loginIds], (c) => supabase.from('profiles').select('id, name:full_name').in('id', c) as unknown as NameRead),
  ])

  for (const s of submissions) s.submitted_by_name = (s.submitted_by_employee ? employees.get(s.submitted_by_employee) : logins.get(s.submitted_by_login)) ?? null
  for (const d of decisions) d.decided_by_name = (d.decided_by_employee ? employees.get(d.decided_by_employee) : logins.get(d.decided_by_login)) ?? null
  for (const g of groups) for (const day of g.days) day.detachment_name = detachments.get(day.detachment_id) ?? null
}

/** Groups per evidence read: the two `.in` lists can match up to this many squared rows, which must stay under PostgREST's 1,000. */
const EVIDENCE_CHUNK = 30

/** Set `start_uncertain` on each group (in place): the streak view's row on `streak_start` says `unknown`. The view is service_role only, so
 *  this is the admin client, asked ONLY for the guards and dates of rows the viewer was already given, never for anything from the request.
 *  A failed read or a missing row falls back to the stored flag. */
async function attachStartUncertain(groups: SevenDayGroup[]): Promise<void> {
  for (let i = 0; i < groups.length; i += EVIDENCE_CHUNK) {
    const chunk = groups.slice(i, i + EVIDENCE_CHUNK)
    const evidence = new Map<string, string>()
    try {
      // The streak matview is not in the generated Database type.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (createAdminClient() as any)
        .from('v_dtr_consecutive_streaks')
        .select('guard_id, work_date, streak_start_evidence')
        .in('guard_id', [...new Set(chunk.map((g) => g.guard_id))])
        .in('work_date', [...new Set(chunk.map((g) => g.streak_start))])
      if (!error) {
        for (const r of (data ?? []) as { guard_id: string; work_date: string; streak_start_evidence: string | null }[]) {
          if (r.streak_start_evidence) evidence.set(`${r.guard_id}|${r.work_date}`, r.streak_start_evidence)
        }
      }
    } catch (e) {
      rethrowControlFlow(e)
    }
    for (const g of chunk) {
      const found = evidence.get(`${g.guard_id}|${g.streak_start}`)
      g.start_uncertain = found ? found === 'unknown' : !g.streak_bounded
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// readers
// ---------------------------------------------------------------------------------------------------------------------------------

/** One page of streak groups with the open advance requests and the counts (seven_day_page). */
export async function loadSevenDayPage(input: SevenDayPageInput): Promise<SevenDayLoadResult<SevenDayPage>> {
  try {
    const supabase = await createClient()
    const args: Record<string, unknown> = {
      p_client_kind: input.clientKind,
      p_overdue_only: input.overdueOnly === true,
      p_offset: Math.max(0, Math.trunc(input.offset ?? 0)),
      p_limit: Math.min(100, Math.max(1, Math.trunc(input.limit ?? DEFAULT_LIMIT))),
    }
    if (input.statuses?.length) args.p_status = input.statuses
    if (input.detachmentId) args.p_detachment_id = input.detachmentId
    if (input.saId) args.p_sa_id = input.saId
    if (input.guardId) args.p_guard_id = input.guardId
    const search = input.search?.trim().slice(0, SEARCH_MAX)
    if (search) args.p_search = search
    const { data, error } = await sevenDayDb(supabase).rpc('seven_day_page', args)
    if (error || !data) return loadError('the 7th-day duty list')
    const page = data as unknown as SevenDayPage
    await Promise.all([attachNames(supabase, page.groups, page.advance), attachStartUncertain(page.groups)])
    return { ok: true, data: page }
  } catch (e) {
    rethrowControlFlow(e)
    return loadError('the 7th-day duty list')
  }
}

type PagedRead = ApprovalClientRead & { advanceTotal: number; pages: number }

/** One pass over every page of a list. */
async function readApprovalPages(input: SevenDayPageInput): Promise<SevenDayLoadResult<PagedRead>> {
  const read = { groups: [] as SevenDayGroup[], totalGroups: 0, truncated: false, advance: [] as SevenDayAdvance[], advanceForApproval: 0, advanceTotal: 0, pages: 0 }
  do {
    const page = await loadSevenDayPage({ ...input, offset: read.pages * APPROVALS_PAGE_SIZE, limit: APPROVALS_PAGE_SIZE })
    if ('error' in page) return page
    // The advance list and its counts are the same on every page of one list.
    if (read.pages === 0) {
      read.advance = page.data.advance
      read.advanceForApproval = page.data.counts.advance_for_approval
      read.advanceTotal = page.data.advance_total
    }
    read.groups.push(...page.data.groups)
    read.totalGroups = page.data.total_groups
    read.pages++
  } while (read.pages * APPROVALS_PAGE_SIZE < read.totalGroups && read.pages < APPROVALS_MAX_PAGES)
  read.truncated = read.pages * APPROVALS_PAGE_SIZE < read.totalGroups
  return { ok: true, data: read }
}

/** What a pass saw: which cases, in which order, at which version. */
const passSignature = (read: ApprovalClientRead) => JSON.stringify([read.totalGroups, read.groups.map((g) => [approvalKey(g), g.days.map((d) => [d.id, d.version])])])

/** Each page is its own database read, so a decision or a new reason in between can move a waiting case into neither page. A list of more than one
 *  page therefore counts only when two passes in a row saw exactly the same, each case once; if it never settles, it is passed on as cut. */
async function readSettledList(input: SevenDayPageInput): Promise<SevenDayLoadResult<PagedRead>> {
  let last = await readApprovalPages(input)
  for (let pass = 2; pass <= APPROVALS_MAX_PASSES; pass++) {
    if ('error' in last || last.data.pages === 1 || last.data.truncated) return last
    const next = await readApprovalPages(input)
    if ('error' in next) return next
    const { groups, totalGroups } = next.data
    const eachOnce = groups.length === totalGroups && new Set(groups.map(approvalKey)).size === totalGroups
    if (eachOnce && passSignature(next.data) === passSignature(last.data)) return next
    last = next
  }
  return 'error' in last ? last : { ok: true, data: { ...last.data, truncated: true } }
}

/** Every open case the filters pick (a day waiting for a reason, or returned), each once, with every open advance request. */
export async function loadSevenDayOpen(input: {
  clientKind: SevenDayClientKind; detachmentId?: string; saId?: string; search?: string; overdueOnly?: boolean
}): Promise<SevenDayLoadResult<SevenDayOpenList>> {
  const read = await readSettledList({ ...input, statuses: ['pending_sa', 'returned'] })
  if ('error' in read) return read
  // A cut read can still hold one case on two pages.
  const groups = [...new Map(read.data.groups.map((g) => [approvalKey(g), g])).values()]
  return { ok: true, data: { groups, truncated: read.data.truncated, advance: read.data.advance, advanceTotal: read.data.advanceTotal } }
}

/** The sites whose days the viewer may file for (their own and their head client's). A dated coverage window lets them read more than this. */
export async function loadViewerSites(): Promise<SevenDayLoadResult<string[]>> {
  try {
    const supabase = await createClient()
    const { data, error } = await sevenDayDb(supabase).rpc('viewer_scope_detachment_ids')
    if (error || !Array.isArray(data)) return loadError('your sites')
    return { ok: true, data: [...new Set((data as unknown[]).filter((x): x is string => typeof x === 'string'))] }
  } catch (e) {
    rethrowControlFlow(e)
    return loadError('your sites')
  }
}

/** One SA's assigned sites (the same source seven_day_page filters on). */
export async function loadSaSites(saId: string): Promise<SevenDayLoadResult<string[]>> {
  try {
    const supabase = await createClient()
    const { data, error } = await supabase.from('detachment_supervisors').select('detachment_id').eq('employee_id', saId)
    if (error || !data) return loadError("the SA's sites")
    return { ok: true, data: [...new Set((data as { detachment_id: string }[]).map((r) => r.detachment_id))] }
  } catch (e) {
    rethrowControlFlow(e)
    return loadError("the SA's sites")
  }
}

/** Both clients go through the same settle loop. */
async function readClientApprovals(clientKind: SevenDayClientKind): Promise<SevenDayLoadResult<ApprovalClientRead>> {
  const read = await readSettledList({ clientKind, statuses: ['for_approval'] })
  if ('error' in read) return read
  return { ok: true, data: { ...read.data, advance: read.data.advance.filter((a) => a.status === 'for_approval') } }
}

/** Everything waiting for an approver's decision, both clients merged (see approvals.ts). One client failing fails the whole list: half a list would look complete. */
export async function loadSevenDayApprovals(): Promise<SevenDayLoadResult<SevenDayApprovalList>> {
  const results = await Promise.all(APPROVAL_CLIENTS.map((c) => readClientApprovals(c)))
  const reads: ApprovalClientRead[] = []
  for (const r of results) {
    if ('error' in r) return r
    reads.push(r.data)
  }
  return { ok: true, data: mergeApprovals(reads) }
}

/** The group a `?case=<dutyId>` deep link points at, even when it is outside the list's filter. `data` is null when the day is not readable (not found or no access). */
export async function loadSevenDayById(dutyId: string): Promise<SevenDayLoadResult<SevenDayGroup | null>> {
  if (!isUuid(dutyId)) return { ok: true, data: null }
  try {
    const supabase = await createClient()
    const { data, error } = await sevenDayDb(supabase).rpc('seven_day_by_id', { p_duty_id: dutyId })
    if (error) return error.code === 'P0002' ? { ok: true, data: null } : loadError('this case')
    if (!data) return { ok: true, data: null }
    const group = data as unknown as SevenDayGroup
    await Promise.all([attachNames(supabase, [group], []), attachStartUncertain([group])])
    return { ok: true, data: group }
  } catch (e) {
    rethrowControlFlow(e)
    return loadError('this case')
  }
}

/** Which (guard, work date) keys have a case, and why not when they have none (seven_day_lookup, 500 keys per call; duplicates folded). */
export async function lookupSevenDay(keys: SevenDayLookupKey[]): Promise<SevenDayLoadResult<SevenDayLookupRow[]>> {
  const unique = new Map<string, { guard_id: string; work_date: string }>()
  for (const k of keys) unique.set(`${k.guardId}|${k.workDate}`, { guard_id: k.guardId, work_date: k.workDate })
  const all = [...unique.values()]
  if (all.length === 0) return { ok: true, data: [] }
  try {
    const supabase = await createClient()
    const chunks: { guard_id: string; work_date: string }[][] = []
    for (let i = 0; i < all.length; i += SEVEN_DAY_LOOKUP_CHUNK) chunks.push(all.slice(i, i + SEVEN_DAY_LOOKUP_CHUNK))
    const answers = await Promise.all(chunks.map((c) => sevenDayDb(supabase).rpc('seven_day_lookup', { p_keys: c })))
    const rows: SevenDayLookupRow[] = []
    for (const a of answers) {
      if (a.error) return loadError('the 7th-day duty cases')
      rows.push(...((a.data ?? []) as unknown as SevenDayLookupRow[]))
    }
    return { ok: true, data: rows }
  } catch (e) {
    rethrowControlFlow(e)
    return loadError('the 7th-day duty cases')
  }
}

/** The tab badge: an SA counts the pending + returned days of their own sites, an approver counts days and advance requests for approval, anyone else 0. Null client = both clients. */
export async function loadSevenDayPendingCount(clientKind: SevenDayClientKind | null): Promise<SevenDayLoadResult<number>> {
  try {
    const supabase = await createClient()
    const { data, error } = await sevenDayDb(supabase).rpc('seven_day_pending_count', clientKind ? { p_client_kind: clientKind } : {})
    if (error || typeof data !== 'number') return loadError('the 7th-day duty count')
    return { ok: true, data }
  } catch (e) {
    rethrowControlFlow(e)
    return loadError('the 7th-day duty count')
  }
}

/** The switch: `active` false means the feature is not live yet (Non-Compliance keeps its old menu); `floor` is the first work date covered. */
export async function loadSevenDayStatus(): Promise<SevenDayLoadResult<SevenDayControlStatus>> {
  try {
    const supabase = await createClient()
    const { data, error } = await sevenDayDb(supabase).rpc('seven_day_status')
    if (error) return loadError('the 7th-day duty status')
    const row = (Array.isArray(data) ? data[0] : data) as SevenDayControlStatus | null | undefined
    return { ok: true, data: { active: row?.active === true, floor: row?.floor ?? null, paused: row?.paused === true } }
  } catch (e) {
    rethrowControlFlow(e)
    return loadError('the 7th-day duty status')
  }
}
