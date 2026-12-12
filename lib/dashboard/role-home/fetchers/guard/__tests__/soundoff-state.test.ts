import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'
import { deriveTodaySoundoffState, getGuardTodaySoundoffState } from '../soundoff-state'

vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-06-17' }))

describe('deriveTodaySoundoffState', () => {
  it('not_started when no rows today', () => {
    expect(deriveTodaySoundoffState([]).state).toBe('not_started')
  })
  it('on_duty after a start with no matching end', () => {
    const r = deriveTodaySoundoffState([
      { type: 'start', submitted_at: '2026-06-17T00:05:00Z' },
    ])
    expect(r.state).toBe('on_duty')
    expect(r.startedAt).toBe('2026-06-17T00:05:00Z')
  })
  it('ended when the latest event is an end', () => {
    const r = deriveTodaySoundoffState([
      { type: 'end', submitted_at: '2026-06-17T10:00:00Z' },
      { type: 'start', submitted_at: '2026-06-17T00:05:00Z' },
    ])
    expect(r.state).toBe('ended')
    expect(r.endedAt).toBe('2026-06-17T10:00:00Z')
  })
  it('day_off when a day_off event exists today', () => {
    expect(deriveTodaySoundoffState([
      { type: 'day_off', submitted_at: '2026-06-17T01:00:00Z' },
    ]).state).toBe('day_off')
  })
  it('ended (NOT day_off) when a stray day_off is filed after a completed shift', () => {
    // Worked shift wins: start 10:02, end 20:00, then a mis-tapped day_off 20:05.
    const r = deriveTodaySoundoffState([
      { type: 'start', submitted_at: '2026-06-17T02:02:00Z' },
      { type: 'end', submitted_at: '2026-06-17T12:00:00Z' },
      { type: 'day_off', submitted_at: '2026-06-17T12:05:00Z' },
    ])
    expect(r.state).toBe('ended')
    expect(r.endedAt).toBe('2026-06-17T12:00:00Z')
  })
  it('ended for an orphan end (no start) — e.g. an SA-backfilled end', () => {
    const r = deriveTodaySoundoffState([
      { type: 'end', submitted_at: '2026-06-17T10:00:00Z' },
    ])
    expect(r.state).toBe('ended')
    expect(r.startedAt).toBeNull()
    expect(r.endedAt).toBe('2026-06-17T10:00:00Z')
  })
  it('on_duty (NOT day_off) when a day_off is filed first and the guard then starts', () => {
    const r = deriveTodaySoundoffState([
      { type: 'day_off', submitted_at: '2026-06-17T01:00:00Z' },
      { type: 'start', submitted_at: '2026-06-17T02:00:00Z' },
    ])
    expect(r.state).toBe('on_duty')
    expect(r.startedAt).toBe('2026-06-17T02:00:00Z')
  })
  it('day_off (NOT ended) for an NS guard who ended this morning then filed a rest-day day_off (#6)', () => {
    // The orphan end (no same-day start) closes yesterday's NS shift, so today's
    // day_off must win — the end belongs to yesterday, not today.
    const r = deriveTodaySoundoffState([
      { type: 'end', submitted_at: '2026-06-17T00:30:00Z' },
      { type: 'day_off', submitted_at: '2026-06-17T02:00:00Z' },
    ])
    expect(r.state).toBe('day_off')
    expect(r.endedAt).toBeNull()
  })
  it('ended (worked wins) when a start today precedes the end, even with a stray day_off', () => {
    // Contrast with the case above: a same-day start means the guard worked
    // today, so the worked shift wins over the day_off.
    const r = deriveTodaySoundoffState([
      { type: 'start', submitted_at: '2026-06-17T00:05:00Z' },
      { type: 'end', submitted_at: '2026-06-17T00:30:00Z' },
      { type: 'day_off', submitted_at: '2026-06-17T02:00:00Z' },
    ])
    expect(r.state).toBe('ended')
  })
})

// #3292: the home page read today's rows under RLS, where a login sees only the rows it filed: a Start filed from the guard's OTHER login read as "no Start today".
describe('getGuardTodaySoundoffState — my_soundoffs_on (#3292)', () => {
  const fallbackRows = { data: [{ type: 'day_off', submitted_at: '2026-06-17T01:00:00Z' }], error: null }
  const read = (rpc: { data?: unknown; error?: unknown }) => {
    const fake = fakeSupabase({ tables: { guard_soundoffs: { select: fallbackRows } }, rpc: { my_soundoffs_on: rpc } })
    return getGuardTodaySoundoffState(fake.client, 'g1').then((state) => ({ state, fake }))
  }

  it('shows on_duty from the RPC rows (a Start the guard\'s other login filed) and asks for the guard and today\'s Manila date', async () => {
    const { state, fake } = await read({ data: [{ type: 'start', submitted_at: '2026-06-17T00:05:00Z' }] })
    expect(state.state).toBe('on_duty')
    expect(fake.rpcCalls).toEqual([{ fn: 'my_soundoffs_on', args: { p_guard: 'g1', p_day: '2026-06-17' } }])
    expect(fake.calls.filter((c) => c.table === 'guard_soundoffs')).toHaveLength(0)
  })

  it('falls back to the direct read when the RPC errors (the migration is not live yet)', async () => {
    const { state, fake } = await read({ data: null, error: { code: 'PGRST202', message: 'function not found' } })
    expect(state.state).toBe('day_off')
    expect(fake.calls.filter((c) => c.table === 'guard_soundoffs')).toHaveLength(1)
  })

  it('falls back to the direct read when the RPC answers nothing (an admin viewing a guard owns no login of it)', async () => {
    const { state } = await read({ data: [] })
    expect(state.state).toBe('day_off')
  })
})
