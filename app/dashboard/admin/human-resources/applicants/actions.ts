'use server'
// app/dashboard/admin/human-resources/applicants/actions.ts
//
// HR's Applicants page. One action per HR function of supabase/migrations/20270405100000_applicants_line.sql, each run
// through the user's own client, so the database checks the rights again.
//
// WRITES answer { ok: true, data: { result: 'ok', ... } } or { ok: true, data: <HrRefusal> } (the database said no: show
// refusalText(data)), or { error } (no rights, too many, or the call failed; `uncertain` = it may have gone through).
// They do NOT revalidate: the page refreshes itself after every answer.
//
// READS never redirect: the page polls readLineVersion, and one failed profile read must not throw an interviewer off
// the page with unsaved notes. So no requireAdmin / requireAdminSection here; the same two checks come back as { error }.
//
// Logs and audit rows: ids and fixed words only.

import { unstable_rethrow } from 'next/navigation'
import { requireAdminSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { CONSENT_VERSION } from '@/lib/applicants/copy'
import { loadOpen, type OpenQuery, type OpenRow } from '@/lib/applicants/load'
import type { AddMatch, HrRefusal } from '@/lib/applicants/refusals'
import type { LackingKey, LineState, PositionKey, Recommendation, StageKey } from '@/lib/applicants/types'
import { loadRehireFlags, type RehireFlag } from '@/lib/awol/rehire-flag'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { PERMISSION_DENIED, writeFailure } from '@/lib/supabase/action-failure'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { createClient } from '@/lib/supabase/server'
import { loadFailedText } from '@/lib/ui/failure-text'
import { isUuid } from '@/lib/uuid'

export type ActionResult<T> = { ok: true; data: T } | { error: string; uncertain?: true }
export type WriteReply<T> = ({ result: 'ok' } & T) | HrRefusal

export type AddApplicantInput = {
  /** One per opened dialog: a retry with the same id and details gets the first answer. */
  requestId: string
  /** "Use this person" from an `exists` answer. */
  existingId: string | null
  /** "Add as a new person" after an `exists` answer with canAddNew. */
  forceNew?: boolean
  firstName: string
  lastName: string
  /** May be empty. */
  cell: string
  position: PositionKey
  adult: boolean
  consent: boolean
}

export type SetStageInput = {
  applicantId: string
  rev: number
  to: StageKey
  reason: string | null
  lacking: LackingKey[]
  detachmentId: string | null
}

export type InterviewInput = {
  visitId: string
  /** 0 for the caller's first notes on this visit, else the rev of their set. */
  rev: number
  training: string
  topSubjects: string[]
  impression: string
  recommendation: Recommendation | null
  uniformComplete: boolean | null
}

export type DetailsInput = {
  applicantId: string
  rev: number
  firstName: string
  lastName: string
  cell: string
  position: PositionKey
}

export type SaveLineSettingsInput = { rev: number; tableCount: number; newScreenKey: boolean; newCode: boolean }

export type LineSettings = { tableCount: number; screenKey: string; code: string; rev: number }

export type LineMoveTo = 'waiting' | 'with_interviewer' | 'done' | 'not_here'

export type ApplicantDetails = {
  id: string
  source: 'walk_in' | 'hr' | 'website' | 'available_posts'
  firstName: string
  lastName: string
  cell: string | null
  position: PositionKey
  stage: StageKey
  stageReason: string | null
  lacking: LackingKey[]
  proposedPost: string | null
  lastVisitDate: string | null
  rev: number
  createdAt: string
}

export type FileVisit = {
  id: string
  date: string
  number: number
  line: LineState
  table: number | null
  secondInterview: boolean
  cameBack: boolean
  signedUpAt: string
  calledAt: string | null
  startedAt: string | null
  finishedAt: string | null
  calledByName: string | null
  stageAtClose: StageKey | null
}

export type FileInterview = {
  id: string
  visitId: string
  visitDate: string
  /** null: the account was deleted. */
  interviewerName: string | null
  /** The caller's own set: the one they may change. */
  mine: boolean
  training: string | null
  impression: string | null
  topSubjects: string[]
  recommendation: Recommendation | null
  uniformComplete: boolean | null
  rev: number
  updatedAt: string
}

export type FileEvent = {
  id: number
  visitId: string | null
  kind: 'created' | 'signed_up' | 'stage' | 'details'
  fromStage: StageKey | null
  toStage: StageKey | null
  reason: string | null
  lacking: LackingKey[]
  proposedPost: string | null
  /** null: a phone, the app, or a deleted account. */
  actorName: string | null
  at: string
}

export type SamePerson = { id: string; name: string; position: PositionKey; stage: StageKey; lastVisitDate: string | null }

export type EmployeeMatch = {
  employeeId: string
  fullName: string
  why: 'name_and_cell' | 'cell' | 'name'
  rehire: RehireFlag | null
}

export type ApplicantFile = {
  details: ApplicantDetails
  /** Newest first. */
  visits: FileVisit[]
  /** Oldest first. */
  interviews: FileInterview[]
  /** Newest first. */
  history: FileEvent[]
  samePerson: SamePerson[]
  employeeMatches: EmployeeMatch[]
}

const SECTION = 'human-resources'

// ── writes ────────────────────────────────────────────────────────────────────

type Reply = { result: string } & Record<string, unknown>

async function editGate(): Promise<{ userId: string } | { error: string }> {
  const section = await requireAdminSectionEdit(SECTION, 'work the applicants line')
  if (!section.ok) return { error: section.error }
  const userId = section.access.userId
  const limit = await gate('applicant_desk', `user:${userId}`, { userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'applicant_desk').message }
  return { userId }
}

function toRefusal(reply: Reply): HrRefusal {
  switch (reply.result) {
    case 'table_busy':
    case 'table_in_use':
      return { result: reply.result, number: reply.number as number }
    case 'no_one_waiting':
      return { result: 'no_one_waiting', skippedSecondInterview: Number(reply.skipped_second_interview ?? 0) }
    case 'exists':
      return {
        result: 'exists',
        canAddNew: reply.can_add_new === true,
        matches: (reply.matches as { id: string; name: string; position: PositionKey; last_visit_date: string | null }[]).map(
          (m): AddMatch => ({ id: m.id, name: m.name, position: m.position, lastVisitDate: m.last_visit_date }),
        ),
      }
    case 'already_exists':
      return { result: 'already_exists', applicantId: reply.applicant_id as string }
    default:
      return { result: reply.result } as HrRefusal
  }
}

/** The gates, then the function, then the audit row of a change that happened. */
async function write<T extends object>(call: {
  fn: string
  args: Record<string, unknown>
  /** How to say it failed (house rule S). */
  words: { verb: string; done: string; refused: string }
  ok: (reply: Reply) => T
  audit?: (reply: Reply) => Omit<Parameters<typeof logAuditEvent>[0], 'actor' | 'request'>
}): Promise<ActionResult<WriteReply<T>>> {
  const allowed = await editGate()
  if ('error' in allowed) return allowed

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status } = await (supabase as any).rpc(call.fn, call.args)
  const reply = data as Reply | null
  if (error || status === 0 || !reply) {
    console.error('[applicants] write failed', { kind: call.fn, code: error?.code })
    if (error?.code === '42501') return { error: PERMISSION_DENIED }
    return writeFailure(error ?? {}, status, call.words)
  }
  if (reply.result !== 'ok') return { ok: true, data: toRefusal(reply) }
  if (call.audit) await logAuditEvent(call.audit(reply))
  return { ok: true, data: { result: 'ok', ...call.ok(reply) } }
}

const newRev = (reply: Reply) => ({ rev: reply.rev as number })
const calledNumber = (reply: Reply) => ({ visitId: reply.visit_id as string, number: reply.number as number, rev: reply.rev as number })
const settingsOf = (reply: Reply): LineSettings => ({
  tableCount: reply.table_count as number,
  screenKey: reply.screen_key as string,
  code: reply.code as string,
  rev: reply.rev as number,
})
const blankToNull = (text: string | null | undefined) => text?.trim() || null

export async function addApplicant(
  input: AddApplicantInput,
): Promise<ActionResult<WriteReply<{ applicantId: string; visitId: string; number: number; day: string; rev: number }>>> {
  return write({
    fn: 'applicant_add_by_hr',
    args: {
      p_request_id: input.requestId,
      p_existing: input.existingId,
      p_first: input.firstName,
      p_last: input.lastName,
      p_cell: blankToNull(input.cell),
      p_position: input.position,
      p_adult: input.adult === true,
      p_consent_version: input.consent === true ? CONSENT_VERSION : '',
      p_force_new: input.forceNew === true,
    },
    words: { verb: 'Add', done: 'added', refused: 'Could not add the applicant. Try again.' },
    ok: (r) => ({
      applicantId: r.applicant_id as string,
      visitId: r.visit_id as string,
      number: r.number as number,
      day: r.day as string,
      rev: r.rev as number,
    }),
    audit: (r) => ({
      action: AUDIT_ACTIONS.applicant.add,
      resourceType: 'applicant',
      resourceId: r.applicant_id as string,
      metadata: { visitId: r.visit_id, existing: input.existingId !== null },
    }),
  })
}

export async function callNextApplicant(
  table: number,
): Promise<ActionResult<WriteReply<{ visitId: string; number: number; rev: number }>>> {
  return write({
    fn: 'applicant_call_next',
    args: { p_table: table },
    words: { verb: 'Call', done: 'called', refused: 'Could not call the next number. Try again.' },
    ok: calledNumber,
    audit: (r) => ({
      action: AUDIT_ACTIONS.applicant.call,
      resourceType: 'applicant_visit',
      resourceId: r.visit_id as string,
      metadata: { table },
    }),
  })
}

/** Also "call again", at the table already called to. */
export async function callApplicant(
  visitId: string,
  rev: number,
  table: number,
): Promise<ActionResult<WriteReply<{ visitId: string; number: number; rev: number }>>> {
  return write({
    fn: 'applicant_call_one',
    args: { p_visit: visitId, p_rev: rev, p_table: table },
    words: { verb: 'Call', done: 'called', refused: 'Could not call that number. Try again.' },
    ok: calledNumber,
    audit: () => ({
      action: AUDIT_ACTIONS.applicant.call,
      resourceType: 'applicant_visit',
      resourceId: visitId,
      metadata: { table },
    }),
  })
}

export async function moveApplicantInLine(
  visitId: string,
  rev: number,
  to: LineMoveTo,
  secondInterview = false,
): Promise<ActionResult<WriteReply<{ rev: number }>>> {
  return write({
    fn: 'applicant_line_move',
    args: { p_visit: visitId, p_rev: rev, p_to: to, p_second_interview: secondInterview },
    words: { verb: 'Change', done: 'changed', refused: 'Could not change the line. Try again.' },
    ok: newRev,
    audit: () => ({
      action: AUDIT_ACTIONS.applicant.line_move,
      resourceType: 'applicant_visit',
      resourceId: visitId,
      metadata: { to, secondInterview },
    }),
  })
}

export async function setApplicantStage(input: SetStageInput): Promise<ActionResult<WriteReply<{ rev: number }>>> {
  return write({
    fn: 'applicant_set_stage',
    args: {
      p_applicant: input.applicantId,
      p_rev: input.rev,
      p_to: input.to,
      p_reason: blankToNull(input.reason),
      p_lacking: input.lacking,
      p_detachment: input.detachmentId || null,
    },
    words: { verb: 'Save', done: 'saved', refused: 'Could not save the status. Try again.' },
    ok: newRev,
    audit: () => ({
      action: AUDIT_ACTIONS.applicant.stage,
      resourceType: 'applicant',
      resourceId: input.applicantId,
      metadata: { to: input.to },
    }),
  })
}

export async function saveApplicantInterview(input: InterviewInput): Promise<ActionResult<WriteReply<{ rev: number }>>> {
  const subjects = input.topSubjects.map((s) => s.trim()).filter(Boolean)
  return write({
    fn: 'applicant_save_interview',
    args: {
      p_visit: input.visitId,
      p_rev: input.rev,
      p_training: blankToNull(input.training),
      p_top_subjects: subjects.length ? subjects : null,
      p_impression: blankToNull(input.impression),
      p_recommendation: input.recommendation,
      p_uniform_complete: input.uniformComplete,
    },
    words: { verb: 'Save', done: 'saved', refused: 'Could not save the interview notes. Try again.' },
    ok: newRev,
    audit: () => ({
      action: AUDIT_ACTIONS.applicant.interview,
      resourceType: 'applicant_visit',
      resourceId: input.visitId,
    }),
  })
}

export async function updateApplicantDetails(input: DetailsInput): Promise<ActionResult<WriteReply<{ rev: number }>>> {
  return write({
    fn: 'applicant_update_details',
    args: {
      p_applicant: input.applicantId,
      p_rev: input.rev,
      p_first: input.firstName,
      p_last: input.lastName,
      p_cell: blankToNull(input.cell),
      p_position: input.position,
    },
    words: { verb: 'Save', done: 'saved', refused: 'Could not save the details. Try again.' },
    ok: newRev,
    audit: () => ({
      action: AUDIT_ACTIONS.applicant.details,
      resourceType: 'applicant',
      resourceId: input.applicantId,
    }),
  })
}

/** Needs the edit right (it shows the room code and screen key), and makes today's code if there is none yet. */
export async function readLineSettings(): Promise<ActionResult<WriteReply<LineSettings>>> {
  return write({
    fn: 'applicant_line_settings_read',
    args: {},
    words: { verb: 'Loading the line settings', done: 'loaded', refused: loadFailedText('the line settings') },
    ok: settingsOf,
  })
}

/** `rev` is the one read (or saved) last: an older one answers `changed`; read again. */
export async function saveLineSettings(input: SaveLineSettingsInput): Promise<ActionResult<WriteReply<LineSettings>>> {
  return write({
    fn: 'applicant_line_settings_save',
    args: {
      p_rev: input.rev,
      p_table_count: input.tableCount,
      p_new_screen_key: input.newScreenKey,
      p_new_code: input.newCode,
    },
    words: { verb: 'Save', done: 'saved', refused: 'Could not save the line settings. Try again.' },
    ok: settingsOf,
    audit: () => ({
      action: AUDIT_ACTIONS.applicant.settings,
      resourceType: 'applicant_line_settings',
      metadata: { tableCount: input.tableCount, newScreenKey: input.newScreenKey, newCode: input.newCode },
    }),
  })
}

// ── reads ─────────────────────────────────────────────────────────────────────

/** The view right, answered as data: no redirect and no throw, also when the profile could not be read. */
async function read<T>(
  what: string,
  run: (supabase: Awaited<ReturnType<typeof createClient>>, userId: string) => Promise<ActionResult<T>>,
): Promise<ActionResult<T>> {
  try {
    const section = await requireSectionView(SECTION)
    if (!section.ok) return { error: section.error }
    // requireSectionView passes non-admins through
    if (!section.access.isAdmin) return { error: PERMISSION_DENIED }
    return await run(await createClient(), section.access.userId)
  } catch (error) {
    unstable_rethrow(error)
    console.error('[applicants] read failed', { kind: what, code: (error as { code?: string } | null)?.code })
    return { error: loadFailedText(what) }
  }
}

/** "Has anything on today's page changed". */
export async function readLineVersion(): Promise<ActionResult<{ day: string; version: string }>> {
  return read('the line', async (supabase) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error, status } = await (supabase as any).rpc('applicant_line_version')
    if (error || status === 0 || data?.result !== 'ok') return { error: loadFailedText('the line') }
    return { ok: true, data: { day: data.day as string, version: data.version as string } }
  })
}

/** All open and the search. The typed text travels in the request body, never in an address. */
export async function searchApplicants(query: OpenQuery): Promise<ActionResult<{ rows: OpenRow[]; total: number }>> {
  return read('the applicants', async (supabase) => ({ ok: true, data: await loadOpen(supabase, query, getRequestTodayPHT()) }))
}

type ApplicantRead = {
  id: string
  source: ApplicantDetails['source']
  first_name: string
  last_name: string
  cell: string | null
  position: PositionKey
  stage: StageKey
  stage_reason: string | null
  lacking: LackingKey[] | null
  proposed_post: string | null
  last_visit_date: string | null
  rev: number
  created_at: string
}

type FileVisitRead = {
  id: string
  visit_date: string
  number: number
  line_state: LineState
  table_no: number | null
  second_interview: boolean
  came_back: boolean
  signed_up_at: string
  called_at: string | null
  started_at: string | null
  finished_at: string | null
  called_by: string | null
  stage_at_close: StageKey | null
}

type InterviewRead = {
  id: string
  visit_id: string
  interviewer_id: string | null
  training: string | null
  impression: string | null
  top_subjects: string[] | null
  recommendation: Recommendation | null
  uniform_complete: boolean | null
  rev: number
  updated_at: string
  applicant_visits: { visit_date: string }
}

type EventRead = {
  id: number
  visit_id: string | null
  kind: FileEvent['kind']
  from_stage: StageKey | null
  to_stage: StageKey | null
  reason: string | null
  lacking: LackingKey[] | null
  proposed_post: string | null
  actor_id: string | null
  at: string
}

/** Everything the applicant's file shows. Opening it is written to the audit log. */
export async function loadApplicantFile(id: string): Promise<ActionResult<ApplicantFile>> {
  return read('this file', async (client, userId) => {
    const notFound = { error: 'That applicant was not found.' }
    if (!isUuid(id)) return notFound
    const failed = { error: loadFailedText('this file') }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supabase = client as any

    const found = await supabase
      .from('applicants')
      .select(
        'id, source, first_name, last_name, cell, position, stage, stage_reason, lacking, proposed_post, last_visit_date, rev, created_at',
      )
      .eq('id', id)
      .maybeSingle()
    if (found.error || found.status === 0) return failed
    const person = found.data as ApplicantRead | null
    if (!person) return notFound

    const [visits, interviews, events, same, matches] = await Promise.all([
      fetchAllRows<FileVisitRead>(() =>
        supabase
          .from('applicant_visits')
          .select(
            'id, visit_date, number, line_state, table_no, second_interview, came_back, signed_up_at, called_at, started_at, ' +
              'finished_at, called_by, stage_at_close',
          )
          .eq('applicant_id', id)
          .order('visit_date', { ascending: false }),
      ),
      fetchAllRows<InterviewRead>(() =>
        supabase
          .from('applicant_interviews')
          .select(
            'id, visit_id, interviewer_id, training, impression, top_subjects, recommendation, uniform_complete, rev, updated_at, ' +
              'applicant_visits!visit_id!inner(applicant_id, visit_date)',
          )
          .eq('applicant_visits.applicant_id', id)
          .order('created_at', { ascending: true }),
      ),
      fetchAllRows<EventRead>(
        () =>
          supabase
            .from('applicant_events')
            .select('id, visit_id, kind, from_stage, to_stage, reason, lacking, proposed_post, actor_id, at')
            .eq('applicant_id', id)
            .order('id', { ascending: false }),
        1000,
        { tiebreak: null },
      ),
      supabase.rpc('applicant_same_person', { p_applicant: id }),
      supabase.rpc('applicant_employee_matches', { p_applicant: id }),
    ])
    if (same.error || same.data?.result !== 'ok' || matches.error || matches.data?.result !== 'ok') return failed

    const actorIds = [
      ...new Set(
        [...visits.map((v) => v.called_by), ...interviews.map((i) => i.interviewer_id), ...events.map((e) => e.actor_id)].filter(
          (v): v is string => !!v,
        ),
      ),
    ]
    const profiles = await selectAllInChunks<{ id: string; full_name: string | null }>(actorIds, (chunk) =>
      supabase.from('profiles').select('id, full_name').in('id', chunk),
    )
    const names = new Map(profiles.map((p) => [p.id, p.full_name]))
    const nameOf = (actorId: string | null) => (actorId ? (names.get(actorId) ?? null) : null)

    const employees = matches.data.rows as { employee_id: string; full_name: string; why: EmployeeMatch['why'] }[]
    // The warning stands on the match; a failed rehire check only leaves its detail out.
    const rehire = await loadRehireFlags(
      supabase,
      employees.map((e) => e.employee_id),
    ).catch((error) => {
      console.error('[applicants] rehire check failed', { error })
      return new Map<string, RehireFlag>()
    })

    await logAuditEvent({ action: AUDIT_ACTIONS.applicant.opened, resourceType: 'applicant', resourceId: id })

    return {
      ok: true,
      data: {
        details: {
          id: person.id,
          source: person.source,
          firstName: person.first_name,
          lastName: person.last_name,
          cell: person.cell,
          position: person.position,
          stage: person.stage,
          stageReason: person.stage_reason,
          lacking: person.lacking ?? [],
          proposedPost: person.proposed_post,
          lastVisitDate: person.last_visit_date,
          rev: person.rev,
          createdAt: person.created_at,
        },
        visits: visits.map((v) => ({
          id: v.id,
          date: v.visit_date,
          number: v.number,
          line: v.line_state,
          table: v.table_no,
          secondInterview: v.second_interview,
          cameBack: v.came_back,
          signedUpAt: v.signed_up_at,
          calledAt: v.called_at,
          startedAt: v.started_at,
          finishedAt: v.finished_at,
          calledByName: nameOf(v.called_by),
          stageAtClose: v.stage_at_close,
        })),
        interviews: interviews.map((i) => ({
          id: i.id,
          visitId: i.visit_id,
          visitDate: i.applicant_visits.visit_date,
          interviewerName: nameOf(i.interviewer_id),
          mine: i.interviewer_id === userId,
          training: i.training,
          impression: i.impression,
          topSubjects: i.top_subjects ?? [],
          recommendation: i.recommendation,
          uniformComplete: i.uniform_complete,
          rev: i.rev,
          updatedAt: i.updated_at,
        })),
        history: events.map((e) => ({
          id: e.id,
          visitId: e.visit_id,
          kind: e.kind,
          fromStage: e.from_stage,
          toStage: e.to_stage,
          reason: e.reason,
          lacking: e.lacking ?? [],
          proposedPost: e.proposed_post,
          actorName: nameOf(e.actor_id),
          at: e.at,
        })),
        samePerson: (
          same.data.rows as { id: string; name: string; position: PositionKey; stage: StageKey; last_visit_date: string | null }[]
        ).map((o) => ({ id: o.id, name: o.name, position: o.position, stage: o.stage, lastVisitDate: o.last_visit_date })),
        employeeMatches: employees.map((e) => ({
          employeeId: e.employee_id,
          fullName: e.full_name,
          why: e.why,
          rehire: rehire.get(e.employee_id) ?? null,
        })),
      },
    }
  })
}
