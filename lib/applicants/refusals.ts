// lib/applicants/refusals.ts
//
// What HR's functions refuse with, and the one sentence HR reads for each. Pure: imported by the actions, the page and tests.
// The codes are the `result` values of the HR functions in supabase/migrations/20270405100000_applicants_line.sql.

import { formatLineNumber } from './copy'
import type { PositionKey } from './types'

/** An applicant already on file that "Add applicant" asks HR about. */
export type AddMatch = { id: string; name: string; position: PositionKey; lastVisitDate: string | null }

export type HrRefusal =
  | {
      result:
        | 'invalid'
        | 'closed'
        | 'changed'
        | 'not_allowed'
        | 'not_today'
        | 'bad_table'
        | 'bad_name'
        | 'bad_cell'
        | 'reason_required'
        | 'lacking_required'
        | 'post_required'
        | 'bad_post'
    }
  /** `number` is the line number sitting at that table. */
  | { result: 'table_busy'; number: number }
  /** `number` is a line number at a table above the new table count. */
  | { result: 'table_in_use'; number: number }
  | { result: 'no_one_waiting'; skippedSecondInterview: number }
  | { result: 'exists'; matches: AddMatch[]; canAddNew: boolean }
  | { result: 'already_exists'; applicantId: string }

export type HrRefusalCode = HrRefusal['result']

const SENTENCES: { [C in HrRefusalCode]: (refusal: HrRefusal & { result: C }) => string } = {
  invalid: () => 'That did not go through. Reload the page and try again.',
  closed: () => 'The line is closed right now.',
  changed: () => 'Someone else just changed this. The list is refreshed.',
  not_allowed: () => 'That change is not allowed for this applicant.',
  not_today: () => 'That visit is from another day, so its place in the line cannot change.',
  bad_table: () => 'That table number is not in use. Pick another table.',
  table_busy: (r) => `That table still has number ${formatLineNumber(r.number)}. Finish with them first.`,
  table_in_use: (r) => `Number ${formatLineNumber(r.number)} is still at a table above that count. Finish with them first.`,
  no_one_waiting: (r) =>
    r.skippedSecondInterview > 0
      ? 'No one else is waiting. A second interview was last at this table: call them from the list, or use another table.'
      : 'No one is waiting in line.',
  bad_name: () => 'Type a first name and a last name, up to 60 letters each.',
  bad_cell: () => 'Type an 11-digit cell number that starts with 09, or leave it empty.',
  exists: (r) =>
    r.canAddNew ? 'Someone with this name is already on file. Check before adding.' : 'This person is already on file. Use that record.',
  already_exists: () => 'Another applicant already has this name and cell number.',
  reason_required: () => 'Type the reason.',
  lacking_required: () => 'Tick at least one missing document.',
  post_required: () => 'Pick the site to endorse to.',
  bad_post: () => 'That site is not open for endorsement. Pick another.',
}

export function refusalText(refusal: HrRefusal): string {
  const sentence = SENTENCES[refusal.result] as ((r: HrRefusal) => string) | undefined
  // a code added to the database later than this list still reads as a sentence
  return sentence ? sentence(refusal) : SENTENCES.invalid({ result: 'invalid' })
}
