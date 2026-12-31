import { describe, it, expect } from 'vitest'
import { deriveDeviationFlag, effectiveAuthHrs, hasAuthorization, pendingShiftNotice } from './home-summary'

describe('deriveDeviationFlag', () => {
  it('no blocks → no deviation', () => {
    expect(deriveDeviationFlag([])).toEqual({ hasDeviation: false, undermannedCount: 0 })
  })

  it('all on/over target → no deviation', () => {
    const blocks = [
      { dsAuthHrs: 100, dsActualHrs: 100, nsAuthHrs: 50, nsActualHrs: 60 },
      { dsAuthHrs: 80, dsActualHrs: 85, nsAuthHrs: 0, nsActualHrs: 0 },
    ]
    expect(deriveDeviationFlag(blocks)).toEqual({ hasDeviation: false, undermannedCount: 0 })
  })

  it('one detachment below combined authorized hours → flagged', () => {
    const blocks = [
      { dsAuthHrs: 100, dsActualHrs: 90, nsAuthHrs: 50, nsActualHrs: 50 }, // -10
      { dsAuthHrs: 80, dsActualHrs: 80, nsAuthHrs: 0, nsActualHrs: 0 },    // 0
    ]
    expect(deriveDeviationFlag(blocks)).toEqual({ hasDeviation: true, undermannedCount: 1 })
  })

  it('tiny rounding deficits under tolerance are ignored', () => {
    const blocks = [{ dsAuthHrs: 100, dsActualHrs: 99.999, nsAuthHrs: 0, nsActualHrs: 0 }]
    expect(deriveDeviationFlag(blocks)).toEqual({ hasDeviation: false, undermannedCount: 0 })
  })

  it('counts multiple undermanned detachments', () => {
    const blocks = [
      { dsAuthHrs: 100, dsActualHrs: 80, nsAuthHrs: 0, nsActualHrs: 0 },
      { dsAuthHrs: 50, dsActualHrs: 40, nsAuthHrs: 0, nsActualHrs: 0 },
      { dsAuthHrs: 20, dsActualHrs: 20, nsAuthHrs: 0, nsActualHrs: 0 },
    ]
    expect(deriveDeviationFlag(blocks)).toEqual({ hasDeviation: true, undermannedCount: 2 })
  })

  it('a site with no recorded hours is not counted; one with an open duty and 0 hours still is', () => {
    const noRecords = { dsAuthHrs: 100, dsActualHrs: 0, nsAuthHrs: 0, nsActualHrs: 0, noHoursRecorded: true }
    const openDuty = { dsAuthHrs: 100, dsActualHrs: 0, nsAuthHrs: 0, nsActualHrs: 0, noHoursRecorded: false }
    expect(deriveDeviationFlag([noRecords])).toEqual({ hasDeviation: false, undermannedCount: 0 })
    expect(deriveDeviationFlag([noRecords, openDuty])).toEqual({ hasDeviation: true, undermannedCount: 1 })
  })

  it('a legitimate temporary reduction does not read as a false undermanned flag', () => {
    // Billed 100, actual 80 would normally flag (-20). An approved temporary
    // reduction of -20 lowers the effective authorization to 80 — on target.
    const blocks = [{ dsAuthHrs: 100, dsActualHrs: 80, nsAuthHrs: 0, nsActualHrs: 0, dsTempHrs: -20, nsTempHrs: 0 }]
    expect(deriveDeviationFlag(blocks)).toEqual({ hasDeviation: false, undermannedCount: 0 })
  })

  it('an approved augmentation raises the bar it is itself judged against', () => {
    // Billed 100 + augmentation +20 = 120 effective authorization; actual 110
    // still reads as undermanned relative to the (now higher) authorized total.
    const blocks = [{ dsAuthHrs: 100, dsActualHrs: 110, nsAuthHrs: 0, nsActualHrs: 0, dsTempHrs: 20, nsTempHrs: 0 }]
    expect(deriveDeviationFlag(blocks)).toEqual({ hasDeviation: true, undermannedCount: 1 })
  })
})

describe('effectiveAuthHrs', () => {
  it('adds the signed temporary figure per shift; billed fields untouched', () => {
    const b = { dsAuthHrs: 100, dsActualHrs: 0, nsAuthHrs: 50, nsActualHrs: 0, dsTempHrs: 36, nsTempHrs: -12 }
    expect(effectiveAuthHrs(b)).toEqual({ ds: 136, ns: 38 })
    expect(b.dsAuthHrs).toBe(100)
  })
  it('treats missing temp fields as 0', () => {
    expect(effectiveAuthHrs({ dsAuthHrs: 8, dsActualHrs: 0, nsAuthHrs: 4, nsActualHrs: 0 })).toEqual({ ds: 8, ns: 4 })
  })
})

describe('hasAuthorization', () => {
  const zero = { dsAuthHrs: 0, dsActualHrs: 0, nsAuthHrs: 0, nsActualHrs: 0 }
  it('no permanent, no temporary → false', () => {
    expect(hasAuthorization(zero)).toBe(false)
  })
  it('temporary-only authorization counts (NS shown, perm NS 0, temp NS 12)', () => {
    const b = { ...zero, nsTempHrs: 12 }
    expect(hasAuthorization(b, false, true)).toBe(true)
  })
  it('permanent reduced to zero by a temporary reduction still counts', () => {
    const b = { ...zero, dsAuthHrs: 96, dsTempHrs: -96 }
    expect(hasAuthorization(b)).toBe(true)
  })
  it('respects the shift filter — DS-only augmentation with NS shown → false', () => {
    const b = { ...zero, dsTempHrs: 24 }
    expect(hasAuthorization(b, false, true)).toBe(false)
    expect(hasAuthorization(b, true, false)).toBe(true)
  })
})

describe('pendingShiftNotice', () => {
  const day = { dsPending: true }
  const night = { nsPending: true }
  const both = { dsPending: true, nsPending: true }

  // Catches the notice calling a waiting day shift "last night's", or counting a shift the filter hides.
  it.each([
    ['nothing waiting', [{}], true, true, null],
    ['night only', [night, night, {}], true, true, "Last night's shift at 2 stores is not counted yet: it is added 2 hours after the shift ends."],
    ['day only', [day], true, true, "Yesterday's day shift at 1 store is not counted yet: it is added 2 hours after the shift ends."],
    ['both', [both, night], true, true, "Yesterday's day shift at 1 store and last night's shift at 2 stores are not counted yet: each is added 2 hours after it ends."],
    ['night hidden', [both, night], true, false, "Yesterday's day shift at 1 store is not counted yet: it is added 2 hours after the shift ends."],
  ] as const)('%s', (_name, blocks, showDS, showNS, expected) => {
    expect(pendingShiftNotice(blocks, showDS, showNS)).toBe(expected)
  })
})
