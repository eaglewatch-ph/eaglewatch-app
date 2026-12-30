import { describe, expect, it } from 'vitest'
import { formatSevenDayBulkCopy, formatSevenDayCopy } from '../format-copy'
import type { SevenDayDay, SevenDayDecision, SevenDayGroup, SevenDaySubmission } from '../types'

// Synthetic data only. Streak starts Mon Mar 1 2027, so day 7 = Sun Mar 7.
const ORIGIN = 'https://app.example.test'
const SUB: SevenDaySubmission = {
  id: 'sub-1',
  reason_preset: 'no_reliever',
  reason_text: 'Reliever called in sick,\nno one else free.',
  submitted_by_login: 'login-1',
  submitted_by_employee: 'emp-1',
  on_behalf: false,
  created_at: '2027-03-07T01:00:00Z',
  submitted_by_name: 'Reyes, Ana',
}
const dec = (outcome: SevenDayDecision['outcome'], note: string | null): SevenDayDecision => ({
  id: 'dec-1',
  submission_id: 'sub-1',
  outcome,
  note,
  decided_by_login: 'login-2',
  decided_by_employee: null,
  created_at: '2027-03-08T02:30:00Z', // 10:30 AM PHT
  decided_by_name: 'Santos, Ben',
})

function day(n: number, over: Partial<SevenDayDay> = {}): SevenDayDay {
  return {
    id: `day-${n}`,
    work_date: `2027-03-${String(n).padStart(2, '0')}`,
    detachment_id: 'det-a',
    detachment_name: 'Site Alpha',
    client_kind: 'mcdonalds',
    shift: 'Night',
    day_number: n,
    status: 'pending_sa',
    version: 1,
    pending_since: '2027-03-07T00:00:00Z',
    overdue: false,
    rejected: false,
    missing_since: null,
    current_submission: null,
    current_decision: null,
    links: [],
    ...over,
  }
}

function group(days: SevenDayDay[], over: Partial<SevenDayGroup> = {}): SevenDayGroup {
  return {
    guard_id: 'guard-1',
    guard_full_name: 'Juan Dela Cruz',
    guard_last_name: 'Dela Cruz',
    guard_first_name: 'Juan',
    guard_code: 'G-0001',
    streak_start: '2027-03-01',
    streak_bounded: true,
    client_kind: 'mcdonalds',
    first_work_date: days[0].work_date,
    last_work_date: days[days.length - 1].work_date,
    day_count: days.length,
    repeat_this_month: 1,
    days,
    ...over,
  }
}

const lines = (text: string) => text.split('\n')

describe('formatSevenDayCopy', () => {
  it('pending: no reason yet, status Pending SA, link to the first selected day', () => {
    const g = group([day(7)])
    expect(formatSevenDayCopy(g, ['day-7'], ORIGIN)).toBe(
      [
        '7TH-DAY DUTY REPORT',
        'Guard: Dela Cruz, Juan (G-0001)',
        'Detachment: Site Alpha',
        'Straight duty: Mar 1, 2027 to Mar 7, 2027 (7 days; 7th day: Mar 7, 2027, Night)',
        'SA: —',
        'Reason: not yet given',
        'Status: Pending SA',
        `Link: ${ORIGIN}/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?case=day-7`,
      ].join('\n'),
    )
  })

  it('returned: shows the SA, the preset and reason on one line, and the return note', () => {
    const g = group([day(7, { status: 'returned', current_submission: SUB, current_decision: dec('returned', 'Add the\nreliever name') })])
    const out = lines(formatSevenDayCopy(g, ['day-7'], ORIGIN))
    expect(out[4]).toBe('SA: Reyes, Ana')
    expect(out[5]).toBe('Reason: No reliever available — Reliever called in sick, no one else free.')
    expect(out[6]).toBe('Status: Returned: Add the reliever name')
  })

  // Failure caught: one day's reason or reliever answer copied to management as that of every selected day.
  it('names each day’s own reason when the selected days differ, and prints a shared one once', () => {
    const filed = (n: number, over: Partial<SevenDaySubmission> = {}) => day(n, { status: 'for_approval', current_submission: { ...SUB, id: `sub-${n}`, reliever_asked: true, ...over } })
    const reason = (days: SevenDayDay[]) => lines(formatSevenDayCopy(group(days), days.map((d) => d.id), ORIGIN))[5]
    const bare = { reason_text: 'No reliever available' }
    const words = 'No reliever available (asked for one) — Reliever called in sick, no one else free.'
    expect(reason([filed(7, bare), filed(8, { reason_preset: 'client_request', reason_text: 'Client request', reliever_asked: null })])).toBe(
      'Reason: day 7: No reliever available (asked for one); day 8: Client request',
    )
    expect(reason([filed(7, bare), filed(8, { ...bare, reliever_asked: false })])).toBe('Reason: day 7: No reliever available (asked for one); day 8: No reliever available (did not ask for one)')
    expect(reason([filed(7), day(8), filed(9)])).toBe(`Reason: days 7, 9: ${words}; day 8: not yet given`)
    expect(reason([filed(7), filed(8)])).toBe(`Reason: ${words}`)
  })

  it('approved: names the approver and the PHT date and time', () => {
    const g = group([day(7, { status: 'approved', current_submission: SUB, current_decision: dec('approved', null) })])
    expect(lines(formatSevenDayCopy(g, ['day-7'], ORIGIN))[6]).toBe('Status: Approved by Santos, Ben Mar 8, 2027, 10:30 AM')
  })

  it('mixed: counts approved against the rest, spans the selected days, and keeps the first selected day in the link', () => {
    const sub = { current_submission: SUB, current_decision: dec('approved', null) }
    const g = group([day(7, { status: 'approved', ...sub }), day(8, { status: 'approved', ...sub }), day(9, { status: 'for_approval', current_submission: SUB })])
    const out = lines(formatSevenDayCopy(g, ['day-7', 'day-8', 'day-9'], ORIGIN))
    expect(out[3]).toBe('Straight duty: Mar 1, 2027 to Mar 9, 2027 (9 days; 7th day: Mar 7, 2027, Night)')
    expect(out[6]).toBe('Status: Mixed: 2 approved, 1 pending')
    expect(out[7]).toBe(`Link: ${ORIGIN}/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?case=day-7`)
  })

  it('rejected: shows the rejection note', () => {
    const g = group([day(7, { status: 'rejected', current_submission: SUB, current_decision: dec('rejected', 'Not a valid reason') })])
    expect(lines(formatSevenDayCopy(g, ['day-7'], ORIGIN))[6]).toBe('Status: Rejected: Not a valid reason')
  })

  it('adds " +1 more" when the selected days span one other detachment', () => {
    const g = group([day(7), day(8, { detachment_id: 'det-b', detachment_name: 'Site Bravo' })])
    expect(lines(formatSevenDayCopy(g, ['day-7', 'day-8'], ORIGIN))[2]).toBe('Detachment: Site Alpha +1 more')
  })

  it('prints "shift unknown" and "no code" when the data has neither', () => {
    const g = group([day(7, { shift: null })], { guard_code: null })
    const out = lines(formatSevenDayCopy(g, ['day-7'], ORIGIN))
    expect(out[1]).toBe('Guard: Dela Cruz, Juan (no code)')
    expect(out[3]).toBe('Straight duty: Mar 1, 2027 to Mar 7, 2027 (7 days; 7th day: Mar 7, 2027, shift unknown)')
  })

  it('mixed with a rejected day: counts the rejection apart from pending', () => {
    const g = group([day(7, { status: 'approved', current_submission: SUB, current_decision: dec('approved', null) }), day(8, { status: 'rejected', current_submission: SUB, current_decision: dec('rejected', 'No') })])
    expect(lines(formatSevenDayCopy(g, ['day-7', 'day-8'], ORIGIN))[6]).toBe('Status: Mixed: 1 approved, 1 rejected')
  })

  it('does not call day 8 the 7th day when the day-7 row is not in the group', () => {
    const g = group([day(8)])
    expect(lines(formatSevenDayCopy(g, ['day-8'], ORIGIN))[3]).toBe('Straight duty: Mar 1, 2027 to Mar 8, 2027 (8 days; 7th day: Mar 7, 2027, shift unknown)')
  })

  // A day off that was not filed leaves the stored flag false, but the start is known: the copied report must not doubt it.
  it('does not say "start uncertain" when the loader found an observed start', () => {
    const g = group([day(7)], { streak_bounded: false, start_uncertain: false })
    expect(lines(formatSevenDayCopy(g, ['day-7'], ORIGIN))[3]).toBe('Straight duty: Mar 1, 2027 to Mar 7, 2027 (7 days; 7th day: Mar 7, 2027, Night)')
  })

  it('marks an unbounded streak "start uncertain"', () => {
    const g = group([day(7)], { streak_bounded: false })
    expect(lines(formatSevenDayCopy(g, ['day-7'], ORIGIN))[3]).toBe(
      'Straight duty: Mar 1, 2027 to Mar 7, 2027 (7 days; 7th day: Mar 7, 2027, Night) — start uncertain',
    )
  })
})

describe('formatSevenDayBulkCopy', () => {
  it('opens with the streak count and the PHT date, then one block per streak (void days left out), blank-line separated', () => {
    const a = group([day(7), day(8, { status: 'void' })])
    const b = group([day(7, { id: 'day-b7' })], { guard_id: 'guard-2', guard_last_name: 'Garcia', guard_first_name: 'Maria', guard_code: 'G-0002' })
    const out = formatSevenDayBulkCopy([{ group: a, dayIds: ['day-7', 'day-8'] }, { group: b, dayIds: ['day-b7'] }], ORIGIN, '2027-03-10')
    const blocks = out.split('\n\n')
    expect(blocks[0]).toBe('7TH-DAY DUTY REPORT — 2 streak(s) — Mar 10, 2027')
    expect(blocks).toHaveLength(3)
    expect(blocks[1]).toBe(formatSevenDayCopy(a, ['day-7'], ORIGIN))
    expect(blocks[2]).toContain('Guard: Garcia, Maria (G-0002)')
  })

  // A tab shows only some days of a streak: copying the rest would report days the list does not show (another SA's, another status).
  it('copies only the days it is given', () => {
    const a = group([day(7), day(8)])
    const out = formatSevenDayBulkCopy([{ group: a, dayIds: ['day-7'] }], ORIGIN, '2027-03-10')
    expect(out.split('\n\n')[1]).toBe(formatSevenDayCopy(a, ['day-7'], ORIGIN))
  })
})

describe('a reason picked with nothing typed', () => {
  // It is stored as the label itself: joined to the label again it would read "Client request — Client request".
  it('is printed once', () => {
    const g = group([day(7, { current_submission: { ...SUB, reason_preset: 'client_request', reason_text: 'Client request' } })])
    expect(lines(formatSevenDayCopy(g, ['day-7'], ORIGIN))).toContain('Reason: Client request')
  })
})
