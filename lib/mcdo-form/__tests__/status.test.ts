import { describe, expect, it } from 'vitest'
import { addDaysPHT } from '@/lib/datetime/pht'
import { CASE_CLOSED_AFTER_DAYS, defaultStatus } from '../status'

const TODAY = '2026-11-12'
const base = { todayPht: TODAY, ongoing: false, caseClosed: false, isUpdate: false, chainOpenUntil: null }

describe('defaultStatus', () => {
  it('exposes the 30-day cutoff', () => {
    expect(CASE_CLOSED_AFTER_DAYS).toBe(30)
  })

  it('an incident exactly 30 days old is FOR FOLLOW-UP, 31 days is CASE CLOSED', () => {
    expect(defaultStatus({ ...base, incidentDay: addDaysPHT(TODAY, -30) })).toBe('FOR FOLLOW-UP')
    expect(defaultStatus({ ...base, incidentDay: addDaysPHT(TODAY, -31) })).toBe('CASE CLOSED')
  })

  it('a fresh incident is FOR FOLLOW-UP', () => {
    expect(defaultStatus({ ...base, incidentDay: TODAY })).toBe('FOR FOLLOW-UP')
  })

  it('an update in an open ongoing chain is PROGRESS REPORT TO FOLLOW', () => {
    expect(
      defaultStatus({
        incidentDay: addDaysPHT(TODAY, -60),
        todayPht: TODAY,
        ongoing: true,
        caseClosed: false,
        isUpdate: true,
        chainOpenUntil: TODAY,
      }),
    ).toBe('PROGRESS REPORT TO FOLLOW')
  })

  it('the first send in an open chain is FOR FOLLOW-UP even when the incident is old', () => {
    expect(
      defaultStatus({
        incidentDay: addDaysPHT(TODAY, -60),
        todayPht: TODAY,
        ongoing: true,
        caseClosed: false,
        isUpdate: false,
        chainOpenUntil: addDaysPHT(TODAY, 3),
      }),
    ).toBe('FOR FOLLOW-UP')
  })

  it('a closed chain falls back to the age rule', () => {
    const closed = addDaysPHT(TODAY, -1)
    expect(
      defaultStatus({ incidentDay: addDaysPHT(TODAY, -60), todayPht: TODAY, ongoing: true, caseClosed: false, isUpdate: true, chainOpenUntil: closed }),
    ).toBe('CASE CLOSED')
    expect(
      defaultStatus({ incidentDay: addDaysPHT(TODAY, -10), todayPht: TODAY, ongoing: true, caseClosed: false, isUpdate: true, chainOpenUntil: closed }),
    ).toBe('FOR FOLLOW-UP')
  })

  it('a non-ongoing type ignores the chain', () => {
    expect(
      defaultStatus({
        incidentDay: addDaysPHT(TODAY, -60),
        todayPht: TODAY,
        ongoing: false,
        caseClosed: false,
        isUpdate: true,
        chainOpenUntil: addDaysPHT(TODAY, 5),
      }),
    ).toBe('CASE CLOSED')
  })

  it('chain-open boundary: open on the last day, closed the day after', () => {
    const args = { incidentDay: addDaysPHT(TODAY, -60), ongoing: true, caseClosed: false, isUpdate: true, chainOpenUntil: TODAY }
    expect(defaultStatus({ ...args, todayPht: TODAY })).toBe('PROGRESS REPORT TO FOLLOW')
    expect(defaultStatus({ ...args, todayPht: addDaysPHT(TODAY, 1) })).toBe('CASE CLOSED')
  })

  describe('send-as-CASE-CLOSED tick', () => {
    it('ticked: a fresh (within 30 days) incident is CASE CLOSED', () => {
      expect(defaultStatus({ ...base, caseClosed: true, incidentDay: TODAY })).toBe('CASE CLOSED')
      expect(defaultStatus({ ...base, caseClosed: true, incidentDay: addDaysPHT(TODAY, -30) })).toBe('CASE CLOSED')
    })

    it('unticked: a fresh incident stays FOR FOLLOW-UP', () => {
      expect(defaultStatus({ ...base, caseClosed: false, incidentDay: TODAY })).toBe('FOR FOLLOW-UP')
    })

    it('ticked but inside an open ongoing chain: the chain status wins', () => {
      const open = { incidentDay: TODAY, todayPht: TODAY, ongoing: true, caseClosed: true, chainOpenUntil: addDaysPHT(TODAY, 3) }
      expect(defaultStatus({ ...open, isUpdate: false })).toBe('FOR FOLLOW-UP')
      expect(defaultStatus({ ...open, isUpdate: true })).toBe('PROGRESS REPORT TO FOLLOW')
    })

    it('ticked with a closed chain is CASE CLOSED', () => {
      expect(
        defaultStatus({ incidentDay: TODAY, todayPht: TODAY, ongoing: true, caseClosed: true, isUpdate: true, chainOpenUntil: addDaysPHT(TODAY, -1) }),
      ).toBe('CASE CLOSED')
    })

    it('older than 30 days is CASE CLOSED whether ticked or not', () => {
      const old = addDaysPHT(TODAY, -31)
      expect(defaultStatus({ ...base, caseClosed: true, incidentDay: old })).toBe('CASE CLOSED')
      expect(defaultStatus({ ...base, caseClosed: false, incidentDay: old })).toBe('CASE CLOSED')
    })
  })
})
