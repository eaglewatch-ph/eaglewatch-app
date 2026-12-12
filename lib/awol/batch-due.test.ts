import { describe, it, expect } from 'vitest'
import { computeWhoIsDue } from './batch-due'

const BASE_CASE = {
  id: 'c1',
  employeeId: 'e1',
  employeeName: 'DELA CRUZ, Juan C.',
  guardCode: 'GC001',
  detachmentName: 'ETON CENTRIS',
  address: '123 Test St, Quezon City 1100',
  currentNoticeSequence: 0,
  lastDutyDate: '2026-05-01',
  aoControlNo: '26-05-01-001',
}

describe('computeWhoIsDue', () => {
  it('sequence=0 confirmed guard is due for 1st notice', () => {
    const due = computeWhoIsDue([BASE_CASE], '2026-06-09')
    expect(due).toHaveLength(1)
    expect(due[0].caseId).toBe('c1')
    expect(due[0].nextSequence).toBe(1)
    expect(due[0].priorNoticeDates).toEqual([])
  })

  it('sequence=1 guard with notice ≥7 days ago is due for 2nd', () => {
    const c = { ...BASE_CASE, id: 'c2', currentNoticeSequence: 1,
      notices: [{ sequence: 1, dateSent: '2026-06-02' }] }
    const due = computeWhoIsDue([c], '2026-06-09')
    expect(due[0].nextSequence).toBe(2)
    expect(due[0].priorNoticeDates).toEqual(['2026-06-02'])
  })

  it('sequence=1 guard with notice sent THIS week is NOT due', () => {
    const c = { ...BASE_CASE, id: 'c3', currentNoticeSequence: 1,
      notices: [{ sequence: 1, dateSent: '2026-06-09' }] }
    expect(computeWhoIsDue([c], '2026-06-09')).toHaveLength(0)
  })

  it('sequence=3 is due for 4th (flags isFinalNotice)', () => {
    const c = { ...BASE_CASE, id: 'c4', currentNoticeSequence: 3,
      notices: [
        { sequence: 1, dateSent: '2026-05-05' },
        { sequence: 2, dateSent: '2026-05-12' },
        { sequence: 3, dateSent: '2026-05-19' },
      ] }
    const due = computeWhoIsDue([c], '2026-06-09')
    expect(due[0].nextSequence).toBe(4)
    expect(due[0].isFinalNotice).toBe(true)
    expect(due[0].priorNoticeDates).toEqual(['2026-05-05', '2026-05-12', '2026-05-19'])
  })

  it('sequence=4 (already permanent) is excluded', () => {
    const c = { ...BASE_CASE, id: 'c5', currentNoticeSequence: 4 }
    expect(computeWhoIsDue([c], '2026-06-09')).toHaveLength(0)
  })

  it('excludes guard with no aoControlNo (flagged as incomplete)', () => {
    const c = { ...BASE_CASE, id: 'c6', aoControlNo: null, currentNoticeSequence: 0 }
    const due = computeWhoIsDue([c], '2026-06-09')
    expect(due[0].missingFields).toContain('ao_control_no')
  })

  it('excludes guard with no lastDutyDate (flagged as incomplete)', () => {
    const c = { ...BASE_CASE, id: 'c7', lastDutyDate: null, currentNoticeSequence: 0 }
    const due = computeWhoIsDue([c], '2026-06-09')
    expect(due[0].missingFields).toContain('last_duty_date')
  })
})
