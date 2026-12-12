// Who belongs on a client's exam roster for a quarter.
//
// Every case below is a real 2026-Q2 McDonald's row that the owner or an SA
// reported, kept as a test because the two halves of the rule pull against each
// other: `employees.detachment_id` lags transfers in BOTH directions, so
// neither the record nor duty history can decide alone.

import { describe, it, expect } from 'vitest'
import {
  EXAM_AWOL_STATUSES,
  EXAM_DISCIPLINE_STATUSES,
  EXAM_OUT_STATUSES,
  employmentChipLabel,
  hasLeftClient,
  isExamRosterEligible,
  type RosterEligibilityInput,
} from '@/lib/client-exams/summary-pure'

const Q2_END = '2026-06-30'

function row(over: Partial<RosterEligibilityInput> = {}): RosterEligibilityInput {
  return {
    status: 'on_duty',
    assignedToClient: true,
    dutyDaysInQuarter: 20,
    lastClientDay: '2026-08-25',
    lastAnyDay: '2026-08-25',
    quarterEnd: Q2_END,
    hasEncodedScore: false,
    ...over,
  }
}

describe('hasLeftClient', () => {
  it('a guard still assigned to the client has not left, whatever duty says', () => {
    expect(hasLeftClient(row({ assignedToClient: true, lastClientDay: null }))).toBe(false)
  })

  it('Carvel: record says Abiva, but McDonald’s is still his latest duty → stays', () => {
    expect(
      hasLeftClient(
        row({
          assignedToClient: false,
          lastClientDay: '2026-08-25', // McDo Store 180
          lastAnyDay: '2026-08-25',
        }),
      ),
    ).toBe(false)
  })

  it('Tavenk: worked McDo past the quarter, but has since moved to a Shell site → left', () => {
    expect(
      hasLeftClient(
        row({
          assignedToClient: false,
          lastClientDay: '2026-08-12', // last McDo day
          lastAnyDay: '2026-08-25', // SLT1, Shell
        }),
      ),
    ).toBe(true)
  })

  it('Delos Santos: last McDo day is inside the quarter and he is at Accenture now → left', () => {
    expect(
      hasLeftClient(
        row({
          assignedToClient: false,
          lastClientDay: '2026-06-19',
          lastAnyDay: '2026-06-19',
        }),
      ),
    ).toBe(true)
  })

  it('never worked the client at all → left', () => {
    expect(
      hasLeftClient(row({ assignedToClient: false, lastClientDay: null, lastAnyDay: '2026-08-25' })),
    ).toBe(true)
  })

  it('duty at the client after the quarter, and no duty anywhere else at all → stays', () => {
    expect(
      hasLeftClient(row({ assignedToClient: false, lastClientDay: '2026-07-10', lastAnyDay: null })),
    ).toBe(false)
  })
})

describe('isExamRosterEligible', () => {
  it('an ordinary assigned guard is eligible', () => {
    expect(isExamRosterEligible(row())).toBe(true)
  })

  it('a guard assigned to the client but with no duty this quarter is still eligible', () => {
    // 50 of 186 on-duty McDonald's guards had zero Q2 days — they were posted
    // later. Requiring duty of everyone would have dropped all of them.
    expect(isExamRosterEligible(row({ dutyDaysInQuarter: 0 }))).toBe(true)
  })

  it.each(EXAM_OUT_STATUSES)('%s with no duty this quarter is dropped', (status) => {
    expect(isExamRosterEligible(row({ status, dutyDaysInQuarter: 0 }))).toBe(false)
  })

  // The rule below REPLACES an earlier one that kept an AWOL guard who had
  // worked any part of the quarter. Bautista (18641) was the row that showed
  // why that was wrong: six days of 2026-Q2, gone on 14 May, and a permanently
  // unfillable row for the rest of the encoding window. Owner ruled 2026-08-26
  // that an AWOL guard leaves the sheet regardless of quarter duty.
  it.each(EXAM_AWOL_STATUSES)('%s is dropped even having worked the quarter', (status) => {
    expect(isExamRosterEligible(row({ status, dutyDaysInQuarter: 7 }))).toBe(false)
  })

  it('Bautista: AWOL notice sent, worked 6 days of the quarter → dropped', () => {
    expect(
      isExamRosterEligible(row({ status: 'awol_notice_sent', dutyDaysInQuarter: 6 })),
    ).toBe(false)
  })

  // Discipline keeps the softer test — a suspension lifts and the guard sits
  // the exam, so quarter duty is still evidence they belong on the sheet.
  it.each(EXAM_DISCIPLINE_STATUSES)('%s that worked the quarter stays', (status) => {
    expect(isExamRosterEligible(row({ status, dutyDaysInQuarter: 7 }))).toBe(true)
  })

  it('Magno: AWOL unverified, no duty — but real scores are encoded → stays', () => {
    expect(
      isExamRosterEligible(
        row({ status: 'awol_unverified', dutyDaysInQuarter: 0, hasEncodedScore: true }),
      ),
    ).toBe(true)
  })

  it('Angeles: AWOL notice sent, no duty, only a text note ("resigned") → dropped', () => {
    // hasEncodedScore is false for a text-only cell — that is the whole point
    // of counting numeric scores rather than rows.
    expect(
      isExamRosterEligible(
        row({ status: 'awol_notice_sent', dutyDaysInQuarter: 0, hasEncodedScore: false }),
      ),
    ).toBe(false)
  })

  it('a departed guard with encoded scores keeps their row', () => {
    expect(
      isExamRosterEligible(
        row({
          assignedToClient: false,
          lastClientDay: '2026-05-10',
          lastAnyDay: '2026-08-25',
          hasEncodedScore: true,
        }),
      ),
    ).toBe(true)
  })

  it('a departed guard with nothing encoded is dropped', () => {
    expect(
      isExamRosterEligible(
        row({ assignedToClient: false, lastClientDay: '2026-05-10', lastAnyDay: '2026-08-25' }),
      ),
    ).toBe(false)
  })

  it('an on-duty guard covering one day elsewhere is NOT treated as departed', () => {
    // Five guards ([name removed]) are all assigned to McDonald's
    // and each had a more recent day at another site. An earlier cut of this
    // rule dropped all five.
    expect(
      isExamRosterEligible(
        row({ assignedToClient: true, lastClientDay: '2026-08-23', lastAnyDay: '2026-08-25' }),
      ),
    ).toBe(true)
  })
})

describe('employmentChipLabel', () => {
  it('says nothing for a guard plainly at post', () => {
    // The common case by far — 189 of 192 McDo rows at time of writing. A badge
    // on nearly every row would be noise, so these must stay null.
    for (const status of ['on_duty', 'borrowed', 'new_guard', 'reserve', 'for_ojt']) {
      expect(employmentChipLabel(status)).toBeNull()
    }
  })

  it('badges every state that keeps a guard off post', () => {
    expect(employmentChipLabel('awol_notice_sent')).toBe('AWOL')
    expect(employmentChipLabel('awol_unverified')).toBe('AWOL')
    expect(employmentChipLabel('awol_confirmed')).toBe('AWOL')
    expect(employmentChipLabel('under_investigation')).toBe('INVESTIGATION')
    expect(employmentChipLabel('suspended')).toBe('SUSPENDED')
    expect(employmentChipLabel('on_sick_leave')).toBe('SICK LEAVE')
    expect(employmentChipLabel('on_emergency_leave')).toBe('EMERG. LEAVE')
  })

  it('handles a null status', () => {
    expect(employmentChipLabel(null)).toBeNull()
  })

  // The name column is a pinned 200px (STICKY.name) and the chip shares it with
  // the name, the guard code and possibly BORROWED. A long label would wrap the
  // cell and desync row heights between the frozen and scrolling halves.
  it('keeps every label short enough for the pinned name column', () => {
    for (const status of [...EXAM_OUT_STATUSES, 'on_emergency_leave', 'on_201_completion_leave']) {
      const label = employmentChipLabel(status)
      expect(label).not.toBeNull()
      expect(label!.length).toBeLessThanOrEqual(13)
    }
  })
})
