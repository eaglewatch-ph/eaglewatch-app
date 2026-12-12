import { describe, it, expect } from 'vitest'
import { INITIAL_SIGNAL, foldSignal, resetSignal } from './tap-to-refresh-signal'

describe('tap-to-refresh signal', () => {
  it('seeds the baseline silently on the first reading', () => {
    expect(foldSignal(INITIAL_SIGNAL, 5)).toEqual({ baseline: 5, newCount: 0 })
  })

  it('stays quiet when the count is unchanged', () => {
    expect(foldSignal({ baseline: 5, newCount: 0 }, 5)).toEqual({ baseline: 5, newCount: 0 })
  })

  it('surfaces the delta when the count grows', () => {
    expect(foldSignal({ baseline: 5, newCount: 0 }, 8)).toEqual({ baseline: 5, newCount: 3 })
  })

  it('grows the delta from the original baseline across polls', () => {
    const a = foldSignal({ baseline: 5, newCount: 0 }, 8) // +3
    expect(foldSignal(a, 10)).toEqual({ baseline: 5, newCount: 5 }) // still measured from 5
  })

  it('lowers the baseline when rows are removed (no banner)', () => {
    expect(foldSignal({ baseline: 5, newCount: 0 }, 3)).toEqual({ baseline: 3, newCount: 0 })
  })

  it('leaves state unchanged on a failed reading (null)', () => {
    expect(foldSignal({ baseline: 5, newCount: 2 }, null)).toEqual({ baseline: 5, newCount: 2 })
    expect(foldSignal(INITIAL_SIGNAL, null)).toEqual(INITIAL_SIGNAL)
  })

  it('reset marks the latest known total as seen', () => {
    expect(resetSignal({ baseline: 5, newCount: 3 })).toEqual({ baseline: 8, newCount: 0 })
    expect(resetSignal(INITIAL_SIGNAL)).toEqual({ baseline: 0, newCount: 0 })
  })
})
