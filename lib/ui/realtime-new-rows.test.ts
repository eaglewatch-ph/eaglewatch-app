// lib/ui/realtime-new-rows.test.ts
import { describe, it, expect } from 'vitest'
import { INITIAL_REALTIME_SEEN, foldRealtimeRow, resetRealtimeSeen } from './realtime-new-rows'

describe('realtime new-rows fold', () => {
  it('counts a fresh matching row and flags it counted', () => {
    const r = foldRealtimeRow(INITIAL_REALTIME_SEEN, 'a', true)
    expect(r.counted).toBe(true)
    expect(r.state.newCount).toBe(1)
  })

  it('ignores rows that miss the predicate', () => {
    const r = foldRealtimeRow(INITIAL_REALTIME_SEEN, 'a', false)
    expect(r.counted).toBe(false)
    expect(r.state.newCount).toBe(0)
  })

  it('ignores a null/undefined id', () => {
    expect(foldRealtimeRow(INITIAL_REALTIME_SEEN, null, true).state.newCount).toBe(0)
    expect(foldRealtimeRow(INITIAL_REALTIME_SEEN, undefined, true).state.newCount).toBe(0)
  })

  it('dedupes by id — a second event for the same row does not recount', () => {
    const first = foldRealtimeRow(INITIAL_REALTIME_SEEN, 'a', true)
    const second = foldRealtimeRow(first.state, 'a', true)
    expect(second.counted).toBe(false)
    expect(second.state.newCount).toBe(1)
  })

  it('accumulates distinct ids', () => {
    let s = INITIAL_REALTIME_SEEN
    s = foldRealtimeRow(s, 'a', true).state
    s = foldRealtimeRow(s, 'b', true).state
    expect(s.newCount).toBe(2)
  })

  it('reset clears the seen set and count', () => {
    const s = foldRealtimeRow(INITIAL_REALTIME_SEEN, 'a', true).state
    expect(resetRealtimeSeen(s)).toEqual(INITIAL_REALTIME_SEEN)
  })
})
