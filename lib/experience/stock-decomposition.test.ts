import { describe, expect, it } from 'vitest'
import { daysToYears } from './experience'
import { decomposeStockDelta, displayStockDelta, experienceDelta, type StockMember } from './stock-decomposition'

const total = (rows: StockMember[]) => daysToYears(rows.reduce((s, r) => s + r.days, 0))

describe('decomposeStockDelta', () => {
  it('splits stayers, joiners and leavers', () => {
    const prev = [{ id: 'a', days: 100 }, { id: 'b', days: 700 }]
    const cur = [{ id: 'a', days: 130 }, { id: 'c', days: 400 }]
    const d = decomposeStockDelta(prev, cur)
    expect(d).toMatchObject({ joinedCount: 1, leftCount: 1, stayedCount: 1 })
    expect(d.accrualYears).toBeCloseTo(daysToYears(30), 10)
    expect(d.joinedYears).toBeCloseTo(daysToYears(400), 10)
    expect(d.leftYears).toBeCloseTo(daysToYears(700), 10)
  })

  it('adds up to the change in total experience — the identity the UI claims', () => {
    const prev = [{ id: 'a', days: 100 }, { id: 'b', days: 700 }, { id: 'd', days: 55 }]
    const cur = [{ id: 'a', days: 130 }, { id: 'c', days: 400 }, { id: 'd', days: 85 }]
    expect(experienceDelta(decomposeStockDelta(prev, cur)))
      .toBeCloseTo(total(cur) - total(prev), 10)
  })

  it('holds the identity when a reconstructed tenure falls between readings', () => {
    // A corrected start date shortens a stayer's tenure: accrual goes negative
    // rather than clamping, or the sum stops matching the plotted total.
    const prev = [{ id: 'a', days: 900 }]
    const cur = [{ id: 'a', days: 400 }]
    const d = decomposeStockDelta(prev, cur)
    expect(d.accrualYears).toBeLessThan(0)
    expect(experienceDelta(d)).toBeCloseTo(total(cur) - total(prev), 10)
  })

  it('handles an empty side without inventing movement', () => {
    expect(decomposeStockDelta([], [])).toMatchObject({
      accrualYears: 0, joinedYears: 0, leftYears: 0,
      joinedCount: 0, leftCount: 0, stayedCount: 0,
    })
    const fresh = decomposeStockDelta([], [{ id: 'a', days: 365 }])
    expect(fresh.joinedCount).toBe(1)
    expect(experienceDelta(fresh)).toBeCloseTo(daysToYears(365), 10)
  })
})

describe('displayStockDelta', () => {
  const round1 = (n: number) => Math.round(n * 10) / 10
  /** What a reader adds up on screen. */
  const printed = (v: { accrualYears: number; joinedYears: number; leftYears: number }) =>
    round1(v.accrualYears + v.joinedYears - v.leftYears)

  it('makes the printed parts reconcile the printed endpoint totals', () => {
    // The live McDonalds case (Aug 2026) the fix was written for: the raw
    // parts round to 12.9 / +0.6 / −7.9 = 5.6, while the endpoint rows the
    // strip prints beside them move 640.1 -> 645.8, i.e. 5.7.
    const d = {
      accrualYears: 12.94, joinedYears: 0.57, leftYears: 7.91,
      joinedCount: 5, leftCount: 5, stayedCount: 189,
    }
    const v = displayStockDelta(d, round1(645.84) - round1(640.14))
    expect(v.changeYears).toBeCloseTo(5.7, 10)
    expect(printed(v)).toBeCloseTo(5.7, 10)
    // Only accrual absorbs the residual; the other two print their own value.
    expect(v.joinedYears).toBeCloseTo(0.6, 10)
    expect(v.leftYears).toBeCloseTo(7.9, 10)
    expect(v.accrualYears).toBeCloseTo(13.0, 10)
  })

  it('targets the true delta when no endpoint totals are on screen', () => {
    const d = {
      accrualYears: 12.94, joinedYears: 0.57, leftYears: 7.91,
      joinedCount: 5, leftCount: 5, stayedCount: 189,
    }
    const v = displayStockDelta(d)
    expect(v.changeYears).toBeCloseTo(round1(12.94 + 0.57 - 7.91), 10)
    expect(printed(v)).toBeCloseTo(v.changeYears, 10)
  })

  it('reconciles a decomposition straight off the real math', () => {
    // Not hand-picked figures: decompose two rosters, then check the printed
    // rows add up to the printed movement in the totals they came from.
    const prev = [{ id: 'a', days: 901 }, { id: 'b', days: 337 }, { id: 'c', days: 59 }]
    const cur = [{ id: 'a', days: 932 }, { id: 'b', days: 368 }, { id: 'd', days: 17 }]
    const totalYrs = (ms: { days: number }[]) => daysToYears(ms.reduce((s, m) => s + m.days, 0))
    const v = displayStockDelta(
      decomposeStockDelta(prev, cur),
      round1(totalYrs(cur)) - round1(totalYrs(prev)),
    )
    expect(printed(v)).toBeCloseTo(round1(totalYrs(cur)) - round1(totalYrs(prev)), 10)
  })

  it('leaves an already-consistent split alone', () => {
    const d = {
      accrualYears: 2, joinedYears: 1, leftYears: 0.5,
      joinedCount: 1, leftCount: 1, stayedCount: 3,
    }
    expect(displayStockDelta(d)).toMatchObject({
      accrualYears: 2, joinedYears: 1, leftYears: 0.5, changeYears: 2.5,
    })
  })

  it('keeps a negative accrual negative', () => {
    // A corrected start date can shrink a stayer's tenure; absorbing the
    // residual must not flip the sign the direction word keys on.
    const d = {
      accrualYears: -4.03, joinedYears: 0.02, leftYears: 0.01,
      joinedCount: 1, leftCount: 1, stayedCount: 2,
    }
    const v = displayStockDelta(d)
    expect(v.accrualYears).toBeLessThan(0)
    expect(printed(v)).toBeCloseTo(v.changeYears, 10)
  })
})
