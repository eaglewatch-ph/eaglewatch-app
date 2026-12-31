// lib/applicants/load.ts
//
// The lists of HR's Applicants page. Every function reads through the client it is given (the signed-in user's, so the
// database decides who sees a row) and THROWS on a failed read: a short list would look like a short line.
// The caller gates on the Human Resources view right.

import { addDaysPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { STAGE_KEYS, type LackingKey, type LineState, type PositionKey, type StageKey } from './types'

/** One visit of a day: a row of Today and of Another date. */
export type DayRow = {
  visitId: string
  applicantId: string
  number: number
  firstName: string
  lastName: string
  name: string
  position: PositionKey
  line: LineState
  /** The table called to; kept while a second interview waits. */
  table: number | null
  cameBack: boolean
  secondInterview: boolean
  signedUpAt: string
  calledAt: string | null
  /** The status now. */
  stage: StageKey
  /** The status at 11:55 PM of that day; null while the day is not closed. */
  stageAtClose: StageKey | null
  lacking: LackingKey[]
  proposedPost: string | null
  /** The applicant's rev: every write on the person or the visit sends it back. */
  rev: number
}

/** A row of All open and of a search. */
export type OpenRow = {
  id: string
  name: string
  position: PositionKey
  stage: StageKey
  lacking: LackingKey[]
  lastVisitDate: string | null
  rev: number
}

export type OpenQuery = {
  q: string
  /** Empty = the open statuses. */
  stages: StageKey[]
  notSeen30: boolean
  /** 1-based. */
  page: number
}

/** The statuses All open shows when no filter is picked. */
export const OPEN_STAGES: readonly StageKey[] = ['new', 'requirement_completion', 'returned', 'passed']
export const OPEN_PAGE_SIZE = 50

/** The end-of-day counts of one closed day. */
export type DayCounts = {
  date: string
  countedAt: string
  /** People who came that day, by their status at 11:55 PM. */
  seen: Record<StageKey, number>
  /** Everyone on file at 11:55 PM, by status. */
  open: Record<StageKey, number>
}

type VisitRead = {
  id: string
  applicant_id: string
  number: number
  line_state: LineState
  table_no: number | null
  came_back: boolean
  second_interview: boolean
  signed_up_at: string
  called_at: string | null
  stage_at_close: StageKey | null
  applicants: {
    first_name: string
    last_name: string
    position: PositionKey
    stage: StageKey
    lacking: LackingKey[] | null
    proposed_post: string | null
    rev: number
  }
}

/** Everyone who signed up on `date`, lowest number first. A date after `today` has no line yet. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadDay(supabase: any, date: string, today: string): Promise<DayRow[]> {
  if (date > today) return []
  const visits = await fetchAllRows<VisitRead>(() =>
    supabase
      .from('applicant_visits')
      .select(
        'id, applicant_id, number, line_state, table_no, came_back, second_interview, signed_up_at, called_at, stage_at_close, ' +
          'applicants!applicant_id(first_name, last_name, position, stage, lacking, proposed_post, rev)',
      )
      .eq('visit_date', date)
      .order('number', { ascending: true }),
  )
  return visits.map((v) => ({
    visitId: v.id,
    applicantId: v.applicant_id,
    number: v.number,
    firstName: v.applicants.first_name,
    lastName: v.applicants.last_name,
    name: `${v.applicants.first_name} ${v.applicants.last_name}`,
    position: v.applicants.position,
    line: v.line_state,
    table: v.table_no,
    cameBack: v.came_back,
    secondInterview: v.second_interview,
    signedUpAt: v.signed_up_at,
    calledAt: v.called_at,
    stage: v.applicants.stage,
    stageAtClose: v.stage_at_close,
    lacking: v.applicants.lacking ?? [],
    proposedPost: v.applicants.proposed_post,
    rev: v.applicants.rev,
  }))
}

type FindReply = {
  result: string
  total: number
  rows: {
    id: string
    name: string
    position: PositionKey
    stage: StageKey
    lacking: LackingKey[] | null
    last_visit_date: string | null
    rev: number
  }[]
}

/**
 * All open, and the search by name or cell number: 50 a page, newest visit first. Always `applicant_find`, never a filter
 * on the table: a typed name or number must not become part of a request address.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadOpen(supabase: any, query: OpenQuery, today: string): Promise<{ rows: OpenRow[]; total: number }> {
  const picked = query.stages.filter((s) => STAGE_KEYS.includes(s))
  const page = Number.isInteger(query.page) && query.page > 1 ? query.page : 1
  const { data, error, status } = await supabase.rpc('applicant_find', {
    p_q: query.q,
    p_stages: picked.length ? picked : OPEN_STAGES,
    p_no_visit_since: query.notSeen30 ? addDaysPHT(today, -30) : null,
    p_limit: OPEN_PAGE_SIZE,
    p_offset: (page - 1) * OPEN_PAGE_SIZE,
  })
  const reply = data as FindReply | null
  if (error || status === 0 || reply?.result !== 'ok') throw new Error('Could not search the applicants.')
  return {
    total: reply.total,
    rows: reply.rows.map((r) => ({
      id: r.id,
      name: r.name,
      position: r.position,
      stage: r.stage,
      lacking: r.lacking ?? [],
      lastVisitDate: r.last_visit_date,
      rev: r.rev,
    })),
  }
}

/** The counts of a closed day, or null when that day is not closed yet. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadDayCounts(supabase: any, date: string): Promise<DayCounts | null> {
  const rows = await fetchAllRows<{ stage: StageKey; seen_count: number; open_count: number; counted_at: string }>(
    () => supabase.from('applicant_daily_counts').select('stage, seen_count, open_count, counted_at').eq('count_date', date),
    1000,
    { tiebreak: 'stage' },
  )
  if (rows.length === 0) return null
  const zero = () => Object.fromEntries(STAGE_KEYS.map((s) => [s, 0])) as Record<StageKey, number>
  const counts: DayCounts = { date, countedAt: rows[0].counted_at, seen: zero(), open: zero() }
  for (const r of rows) {
    counts.seen[r.stage] = r.seen_count
    counts.open[r.stage] = r.open_count
  }
  return counts
}
