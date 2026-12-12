// lib/awol/rehire-flag.ts
// Derived "rehired after permanent AWOL" flag (PR12). NEVER stored — the
// repeat-awol precedent: stored flags drift, the DB is the truth. Pure
// classifier here; batch loader + facet helper below (Task 3) share it so
// profile / AO form / list / anomaly can't disagree.
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import type { IasLinkRef } from './discipline-link'
import { selectInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getIasLinksForCases } from './discipline-link'

/** Must match the migration seed 20260717120000 exactly — code resolves the
 *  label by name. */
export const REHIRE_CLEARANCE_LABEL = 'Rehire clearance — prior permanent AWOL'

export type RehireEvidence = {
  source: 'episode' | 'awol_case' | 'movement'
  /** ISO date (episodes end_date / case closed_at date-part / movement effective_date). */
  date: string | null
  detachmentName: string | null
  caseId?: string
  iasLink?: IasLinkRef
}

export type ClearanceTag = { id: string; resolvedAt: string | null; blocking: boolean }

export type RehireFlag = {
  flagged: boolean
  /** Newest first; null dates last. */
  evidence: RehireEvidence[]
  clearanceTag: ClearanceTag | null
}

export type EpisodeEvidenceRow = { end_date: string | null; exit_reason: string | null; detachment_name: string | null }
export type CaseEvidenceRow = { id: string; outcome: string | null; closed_at: string | null; detachment_name: string | null }
export type MovementEvidenceRow = { movement_type: string; effective_date: string | null; detachment_name: string | null }
export type ClearanceTagRow = { id: string; resolved_at: string | null; blocks_assignment_orders: boolean; created_at?: string | null }

/** "Back in play" = any status outside the 5 terminal ones. Deliberately NOT
 *  EMPLOYEE_ACTIVE_WORKFORCE_STATUSES — that excludes tier I
 *  (new_guard/for_interview/for_ojt), exactly where a rehired guard sits
 *  right after re-entry. */
export function isRehireContext(status: string | null | undefined): boolean {
  if (!status) return false
  return !(EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(status)
}

const datePart = (d: string | null): string | null => (d ? d.slice(0, 10) : null)

/** Pure classifier over pre-fetched rows already attributed to ONE guard
 *  (sibling attribution is the loader's job). */
export function classifyRehire(input: {
  episodes: EpisodeEvidenceRow[]
  cases: CaseEvidenceRow[]
  movements: MovementEvidenceRow[]
  tags: ClearanceTagRow[]
  iasByCaseId?: Map<string, IasLinkRef>
}): RehireFlag {
  const evidence: RehireEvidence[] = []

  const closedPermanent = input.cases.filter(
    (c) => c.outcome === 'permanent' && c.closed_at != null,
  )
  const caseDates = new Set(closedPermanent.map((c) => datePart(c.closed_at)))
  for (const c of closedPermanent) {
    evidence.push({
      source: 'awol_case',
      date: datePart(c.closed_at),
      detachmentName: c.detachment_name,
      caseId: c.id,
      iasLink: input.iasByCaseId?.get(c.id),
    })
  }

  for (const e of input.episodes) {
    if (e.exit_reason !== 'awol_permanent') continue
    evidence.push({ source: 'episode', date: datePart(e.end_date), detachmentName: e.detachment_name })
  }

  for (const m of input.movements) {
    if (m.movement_type !== 'awol_permanent') continue
    // A movement mirroring a case on the same date collapses into the case
    // entry (which carries the richer IAS link).
    if (caseDates.has(datePart(m.effective_date))) continue
    evidence.push({ source: 'movement', date: datePart(m.effective_date), detachmentName: m.detachment_name })
  }

  evidence.sort((a, b) => {
    if (a.date === b.date) return 0
    if (a.date == null) return 1
    if (b.date == null) return -1
    return a.date < b.date ? 1 : -1
  })

  const unresolved = input.tags.filter((t) => t.resolved_at == null)
  const pick =
    unresolved[0] ??
    [...input.tags].sort((a, b) => ((a.created_at ?? '') < (b.created_at ?? '') ? 1 : -1))[0] ??
    null
  const clearanceTag: ClearanceTag | null = pick
    ? { id: pick.id, resolvedAt: pick.resolved_at, blocking: pick.blocks_assignment_orders }
    : null

  return { flagged: evidence.length > 0, evidence, clearanceTag }
}

// ── Loaders (server-side; client passed in so both server components and
//    admin-client actions can share them) ─────────────────────────────────

/** Resolve the seeded clearance label id by exact name. null = label missing
 *  (deleted by an admin) — callers treat that as "no clearance tags exist"
 *  (flag stays visible: the safe direction). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function resolveRehireLabelId(client: any): Promise<string | null> {
  const { data } = await client
    .from('non_conforming_tag_labels')
    .select('id')
    .eq('label', REHIRE_CLEARANCE_LABEL)
    .maybeSingle()
  return data?.id ?? null
}

/** Expand employee ids through person_group_id siblings (loadEmployeeEpisodes
 *  pattern). Returns: for each REQUESTED id, the set of ids whose evidence
 *  counts for it (self + group members).
 *
 *  `throwOnError` (default false, `selectInChunks`-style swallow) — set true
 *  for paths that must fail loud (the anomaly/facet id-set path) rather than
 *  silently under-including siblings on a transient query error. The default
 *  advisory path (`loadRehireFlags`, whose callers all degrade-on-catch)
 *  stays swallow-friendly. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function expandSiblings(client: any, ids: string[], opts: { throwOnError?: boolean } = {}): Promise<Map<string, string[]>> {
  const readChunks = opts.throwOnError ? selectInChunksStrict : selectInChunks
  const own = await readChunks<{ id: string; person_group_id: string | null }>(
    ids,
    (chunk) => client.from('employees').select('id, person_group_id').in('id', chunk),
  )
  const pgids = Array.from(new Set(own.map((r) => r.person_group_id).filter((x): x is string => Boolean(x))))
  const members = pgids.length
    ? await readChunks<{ id: string; person_group_id: string | null }>(
        pgids,
        (chunk) => client.from('employees').select('id, person_group_id').in('person_group_id', chunk),
      )
    : []
  const byGroup = new Map<string, string[]>()
  for (const m of members) {
    if (!m.person_group_id) continue
    const a = byGroup.get(m.person_group_id) ?? []
    a.push(m.id)
    byGroup.set(m.person_group_id, a)
  }
  const out = new Map<string, string[]>()
  for (const r of own) {
    out.set(r.id, r.person_group_id ? (byGroup.get(r.person_group_id) ?? [r.id]) : [r.id])
  }
  for (const id of ids) if (!out.has(id)) out.set(id, [id])
  return out
}

type RawEpisode = { employee_id: string; end_date: string | null; exit_reason: string | null; detachments: { name: string } | null }
type RawCase = { id: string; employee_id: string; outcome: string | null; closed_at: string | null; detachments: { name: string } | null }
type RawMovement = { guard_id: string; movement_type: string; effective_date: string | null; detachments: { name: string } | null }
type RawTag = { id: string; employee_id: string; resolved_at: string | null; blocks_assignment_orders: boolean; created_at: string | null }

/** Batch rehire-flag loader (chunk-safe). Sibling evidence is attributed to
 *  every requested member of the person group. Empty input short-circuits. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadRehireFlags(client: any, employeeIds: string[]): Promise<Map<string, RehireFlag>> {
  const out = new Map<string, RehireFlag>()
  const ids = Array.from(new Set(employeeIds.filter(Boolean)))
  if (ids.length === 0) return out

  // Independent lookups — parallel (the label resolve doesn't depend on the
  // sibling expansion).
  const [siblingsByRequested, labelId] = await Promise.all([
    expandSiblings(client, ids),
    resolveRehireLabelId(client),
  ])
  const allIds = Array.from(new Set(Array.from(siblingsByRequested.values()).flat()))

  const [episodes, cases, movements, tags] = await Promise.all([
    selectInChunks<RawEpisode>(allIds, (chunk) => client
      .from('employee_employment_episodes')
      .select('employee_id, end_date, exit_reason, detachments!detachment_id(name)')
      .eq('exit_reason', 'awol_permanent')
      .in('employee_id', chunk)),
    selectInChunks<RawCase>(allIds, (chunk) => client
      .from('awol_cases')
      .select('id, employee_id, outcome, closed_at, detachments!detachment_id(name)')
      .eq('outcome', 'permanent')
      .not('closed_at', 'is', null)
      .in('employee_id', chunk)),
    selectInChunks<RawMovement>(allIds, (chunk) => client
      .from('guard_movement_reports')
      .select('guard_id, movement_type, effective_date, detachments!detachment_id(name)')
      .eq('movement_type', 'awol_permanent')
      // A cancelled/withdrawn permanent-AWOL movement didn't happen — exclude
      // it (rows are status-flipped, not deleted). Keep this filter in sync
      // with listFlaggedEmployeeIds' movement query below.
      .not('review_status', 'in', '(cancelled,withdrawn)')
      .in('guard_id', chunk)),
    labelId
      ? selectInChunks<RawTag>(allIds, (chunk) => client
          .from('non_conforming_tags')
          .select('id, employee_id, resolved_at, blocks_assignment_orders, created_at')
          .eq('label_id', labelId)
          .in('employee_id', chunk))
      : Promise.resolve([] as RawTag[]),
  ])

  // Same lenient read as its siblings above: a failed link read keeps "no discipline case filed" (today's result), plus a log.
  const iasByCaseId = await getIasLinksForCases(client, cases.map((c) => c.id)).catch((e) => {
    console.error('[awol] rehire discipline links failed', { error: e })
    return new Map<string, { id: string; blotterCaseNo: string }>()
  })

  const epBy = groupBy(episodes, (r) => r.employee_id)
  const csBy = groupBy(cases, (r) => r.employee_id)
  const mvBy = groupBy(movements, (r) => r.guard_id)
  const tagBy = groupBy(tags, (r) => r.employee_id)

  for (const id of ids) {
    const members = siblingsByRequested.get(id) ?? [id]
    out.set(id, classifyRehire({
      episodes: members.flatMap((m) => (epBy.get(m) ?? []).map((r) => ({
        end_date: r.end_date, exit_reason: r.exit_reason, detachment_name: r.detachments?.name ?? null,
      }))),
      cases: members.flatMap((m) => (csBy.get(m) ?? []).map((r) => ({
        id: r.id, outcome: r.outcome, closed_at: r.closed_at, detachment_name: r.detachments?.name ?? null,
      }))),
      movements: members.flatMap((m) => (mvBy.get(m) ?? []).map((r) => ({
        movement_type: r.movement_type, effective_date: r.effective_date, detachment_name: r.detachments?.name ?? null,
      }))),
      tags: members.flatMap((m) => (tagBy.get(m) ?? []).map((r) => ({
        id: r.id, resolved_at: r.resolved_at, blocks_assignment_orders: r.blocks_assignment_orders, created_at: r.created_at,
      }))),
      iasByCaseId,
    }))
  }
  return out
}

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const r of rows) {
    const k = key(r)
    const a = m.get(k) ?? []
    a.push(r)
    m.set(k, a)
  }
  return m
}

/** Facet/anomaly helper: ids of EVERY employee with permanent-AWOL history
 *  (sibling-expanded). 3 indexed full-source queries — the history cohort is
 *  bounded (hundreds), never the 11k roster. THROWS on query error so the
 *  anomaly rule can report UNAVAILABLE instead of a false all-clear. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function listFlaggedEmployeeIds(client: any): Promise<Set<string>> {
  // Runaway tripwire only — `fetchAllRows` pages past PostgREST's ceiling, so
  // this is no longer the truncation check.
  //
  // It used to be, and it never worked: a bare `.limit(5000)` does NOT lift
  // PostgREST's `db-max-rows` cap of 1,000. The seed query silently returned
  // the first 1,000 rows with no error, so the `>= CAP` guard below could never
  // fire — the cohort would just quietly shrink. The episodes evidence set is
  // at 904 rows today, 96 short of tripping it into exactly that failure, and
  // the sibling "Medical expired" facet DID ship with this bug and reported 902
  // guards instead of 1,194. Fixed here before it bit this one too.
  const CAP = 20000
  const [eps, cases, movs] = await Promise.all([
    fetchAllRows<{ employee_id: string }>(() =>
      client.from('employee_employment_episodes').select('id, employee_id').eq('exit_reason', 'awol_permanent')),
    fetchAllRows<{ employee_id: string }>(() =>
      client.from('awol_cases').select('id, employee_id').eq('outcome', 'permanent').not('closed_at', 'is', null)),
    // Mirror loadRehireFlags: a cancelled/withdrawn permanent-AWOL movement didn't happen.
    fetchAllRows<{ guard_id: string }>(() =>
      client.from('guard_movement_reports').select('id, guard_id').eq('movement_type', 'awol_permanent').not('review_status', 'in', '(cancelled,withdrawn)')),
  ])
  for (const [label, rows] of [['episodes', eps], ['awol_cases', cases], ['movements', movs]] as const) {
    if (rows.length >= CAP) {
      throw new Error(`rehire flag: evidence set exceeded CAP — ${label} cohort too large`)
    }
  }
  const seed = new Set<string>([
    ...eps.map((r) => r.employee_id),
    ...cases.map((r) => r.employee_id),
    ...movs.map((r) => r.guard_id),
  ].filter(Boolean))
  if (seed.size === 0) return seed
  // Sibling expansion must be error-strict here too: swallowing a chunk
  // error would drop sibling additions and miss exactly the new-row
  // reapplicant cohort this facet exists to catch.
  const siblings = await expandSiblings(client, Array.from(seed), { throwOnError: true })
  const out = new Set<string>()
  for (const members of siblings.values()) for (const m of members) out.add(m)
  return out
}
