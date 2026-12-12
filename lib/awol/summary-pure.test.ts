import { describe, it, expect } from 'vitest'
import { summarizeAwolCases, countRepeatOffenders, type AwolCaseLite } from './summary-pure'

const mk = (over: Partial<AwolCaseLite>): AwolCaseLite => ({
  hold_state: 'eligible', confirmed_at: null, current_notice_sequence: 0, ...over,
})

describe('summarizeAwolCases', () => {
  it('breaks open cases down by stage, with notice_sent split by sequence', () => {
    const r = summarizeAwolCases([
      mk({ confirmed_at: '2026-06-01', current_notice_sequence: 0 }),
      mk({ confirmed_at: '2026-06-01', current_notice_sequence: 1 }),
      mk({ confirmed_at: '2026-06-01', current_notice_sequence: 1 }),
      mk({ confirmed_at: '2026-06-01', current_notice_sequence: 3 }),
      mk({ hold_state: 'dmc_hold' }),
      mk({ hold_state: 'needs_attention' }),
      mk({ confirmed_at: null }),
    ])
    expect(r.total).toBe(7)
    expect(r.confirmed).toBe(1)
    expect(r.bySequence).toEqual([2, 0, 1, 0])
    expect(r.onHold).toBe(1)
    expect(r.needsAttention).toBe(1)
    expect(r.awaitingConfirmation).toBe(1)
  })
  it('is empty-safe', () => {
    const r = summarizeAwolCases([])
    expect(r.total).toBe(0)
    expect(r.confirmed).toBe(0)
    expect(r.bySequence).toEqual([0, 0, 0, 0])
  })
})

describe('countRepeatOffenders', () => {
  it('counts open cases whose employee_id is in the repeat set', () => {
    const openCases = [
      { employee_id: 'guard-a' },
      { employee_id: 'guard-b' },
    ]
    const repeatGuardIds = new Set(['guard-a'])
    expect(countRepeatOffenders(openCases, repeatGuardIds)).toBe(1)
  })

  it('returns 0 when no open cases match the repeat set', () => {
    const openCases = [
      { employee_id: 'guard-a' },
      { employee_id: 'guard-b' },
    ]
    expect(countRepeatOffenders(openCases, new Set())).toBe(0)
  })

  it('returns 0 when open cases list is empty', () => {
    expect(countRepeatOffenders([], new Set(['guard-a']))).toBe(0)
  })

  it('counts all matching open cases when multiple guards are repeat offenders', () => {
    const openCases = [
      { employee_id: 'guard-a' },
      { employee_id: 'guard-b' },
      { employee_id: 'guard-c' },
    ]
    const repeatGuardIds = new Set(['guard-a', 'guard-c'])
    expect(countRepeatOffenders(openCases, repeatGuardIds)).toBe(2)
  })
})
