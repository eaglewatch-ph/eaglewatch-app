import { describe, it, expect } from 'vitest'
import {
  classifyFiling,
  isBulkDismissable,
  bulkDismissReason,
  filingChipText,
  BUCKET_ORDER,
  BUCKET_LABEL,
} from './resumed-filing'

const TODAY = '2026-08-28'

describe('classifyFiling', () => {
  it('flags a guard who filed AFTER the case was opened as resumed', () => {
    // The real shape: Volezu, Nogu A. — case opened 2026-06-10, still filing
    // attendance on 2026-08-27, 78 days later, and still sitting on Review.
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-08-27', today: TODAY })
    expect(sig.bucket).toBe('resumed')
    expect(sig.daysAfterDetection).toBe(78)
    expect(sig.daysSinceLastPresent).toBe(1)
  })

  it('treats a guard whose last DTR predates detection as silent — the real exposure', () => {
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-06-01', today: TODAY })
    expect(sig.bucket).toBe('silent')
    expect(sig.daysAfterDetection).toBeNull()
    expect(sig.daysSinceLastPresent).toBe(88)
  })

  it('separates "never filed" from "silent"', () => {
    // Not a cosmetic split: a guard who never filed at all was usually assigned
    // and never started, so "stopped showing up" is the wrong story and a
    // notice may be the wrong instrument. Folding these into `silent` would
    // hide that distinction behind a single count.
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: null, today: TODAY })
    expect(sig.bucket).toBe('never_filed')
    expect(sig.lastPresent).toBeNull()
    expect(sig.daysSinceLastPresent).toBeNull()
  })

  it('does NOT call a present day ON the detection day "resumed"', () => {
    // The boundary case, and the one that would quietly over-dismiss. The
    // no-show rule looks back ≥7 days, so a present row on the detection date
    // is part of the picture that OPENED the case — not evidence of a return.
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-06-10', today: TODAY })
    expect(sig.bucket).toBe('silent')
  })

  it('does NOT call a present day BEFORE detection "resumed", even by one day', () => {
    expect(classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-06-09', today: TODAY }).bucket).toBe('silent')
  })

  it('calls a present day one day after detection "resumed"', () => {
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-06-11', today: TODAY })
    expect(sig.bucket).toBe('resumed')
    expect(sig.daysAfterDetection).toBe(1)
  })

  it('crosses a month and a DST-free year boundary without drifting', () => {
    // PHT has no DST, but the helpers anchor at noon UTC precisely so a date
    // string never lands on the wrong day in a non-PHT host (CI runs in UTC).
    expect(classifyFiling({ detectedOn: '2025-12-30', lastPresent: '2026-01-02', today: TODAY }).daysAfterDetection).toBe(3)
    expect(classifyFiling({ detectedOn: '2026-01-31', lastPresent: '2026-03-01', today: TODAY }).daysAfterDetection).toBe(29)
  })
})

describe('isBulkDismissable — the one-directional safety rule', () => {
  it('accepts a recent resumption', () => {
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-08-27', today: TODAY })
    expect(isBulkDismissable(sig)).toBe(true)
  })

  it('REJECTS a resumption that has itself gone stale', () => {
    // 🚨 The dangerous one. This guard IS `resumed` by the letter of the rule —
    // they filed after detection — but that was in June and they have been
    // absent since. Bulk-dismissing them closes a LIVE case and stops a notice
    // that should go out. Being wrong in this direction is much worse than
    // leaving a row on the queue, so the rule fails closed.
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-06-20', today: TODAY })
    expect(sig.bucket).toBe('resumed')
    expect(isBulkDismissable(sig)).toBe(false)
  })

  it('REJECTS silent and never-filed rows outright', () => {
    expect(isBulkDismissable(classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-06-01', today: TODAY }))).toBe(false)
    expect(isBulkDismissable(classifyFiling({ detectedOn: '2026-06-10', lastPresent: null, today: TODAY }))).toBe(false)
  })

  it('is inclusive exactly at the 30-day boundary and rejects 31', () => {
    const at30 = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-07-29', today: TODAY })
    expect(at30.daysSinceLastPresent).toBe(30)
    expect(isBulkDismissable(at30)).toBe(true)

    const at31 = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-07-28', today: TODAY })
    expect(at31.daysSinceLastPresent).toBe(31)
    expect(isBulkDismissable(at31)).toBe(false)
  })

  it('honours a caller-supplied window', () => {
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-08-01', today: TODAY })
    expect(isBulkDismissable(sig, 30)).toBe(true)
    expect(isBulkDismissable(sig, 7)).toBe(false)
  })
})

describe('reason + chip text', () => {
  it('quotes the evidence in the audit reason', () => {
    // The audit row has to say WHY, not just that somebody clicked a button —
    // a dismissal that only records "bulk" is unreviewable a month later.
    const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent: '2026-08-27', today: TODAY })
    const reason = bulkDismissReason(sig)
    expect(reason).toContain('2026-08-27')
    expect(reason).toContain('78')
  })

  it('always names the date it is asserting from', () => {
    for (const lastPresent of ['2026-08-27', '2026-06-01']) {
      const sig = classifyFiling({ detectedOn: '2026-06-10', lastPresent, today: TODAY })
      expect(filingChipText(sig)).toContain(lastPresent)
    }
    expect(filingChipText(classifyFiling({ detectedOn: '2026-06-10', lastPresent: null, today: TODAY })))
      .toBe('Never filed DTR')
  })
})

describe('bucket constants stay in sync', () => {
  it('BUCKET_ORDER covers every label exactly once', () => {
    expect([...BUCKET_ORDER].sort()).toEqual(Object.keys(BUCKET_LABEL).sort())
    expect(new Set(BUCKET_ORDER).size).toBe(BUCKET_ORDER.length)
  })
})
