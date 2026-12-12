import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-12' }))

import { getSaTodaySoundoffState, saDutyPill } from '../soundoff-state'

type Res = { data: unknown; error: unknown; status?: number }
function fakeClient(res: Res) {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'gte', 'lte', 'is', 'order', 'limit']) q[m] = () => q
  q.then = (resolve: (r: Res) => unknown) => resolve(res)
  return { from: () => q }
}
const UNAVAILABLE = { state: 'unavailable', startedAt: null, endedAt: null }

describe('getSaTodaySoundoffState - a failed read is unavailable, never not_started', () => {
  it('a start today → on_duty (success unchanged)', async () => {
    const r = await getSaTodaySoundoffState(fakeClient({ data: [{ type: 'start', submitted_at: '2026-10-12T00:00:00Z' }], error: null, status: 200 }), 'sa1')
    expect(r).toEqual({ state: 'on_duty', startedAt: '2026-10-12T00:00:00Z', endedAt: null })
  })
  it('a successful read with no rows → not_started (a real "not sounded off")', async () => {
    expect(await getSaTodaySoundoffState(fakeClient({ data: [], error: null, status: 200 }), 'sa1')).toEqual({ state: 'not_started', startedAt: null, endedAt: null })
  })
  it('an errored read → unavailable', async () => {
    expect(await getSaTodaySoundoffState(fakeClient({ data: null, error: { message: 'boom' }, status: 500 }), 'sa1')).toEqual(UNAVAILABLE)
  })
  it('a read that never reached the server (status 0) → unavailable', async () => {
    expect(await getSaTodaySoundoffState(fakeClient({ data: null, error: null, status: 0 }), 'sa1')).toEqual(UNAVAILABLE)
  })
  it('null data with no error is not an empty list → unavailable', async () => {
    expect(await getSaTodaySoundoffState(fakeClient({ data: null, error: null, status: 200 }), 'sa1')).toEqual(UNAVAILABLE)
  })
})

describe('saDutyPill', () => {
  it.each([
    ['on_duty', 'On Duty', 'ok'],
    ['day_off', 'Day Off', 'muted'],
    ['ended', 'Duty Done', 'muted'],
    ['not_started', 'Off Duty', 'warn'],
    ['unavailable', 'Duty status unknown', 'warn'],
  ] as const)('%s → %s', (state, label, tone) => {
    expect(saDutyPill({ state, startedAt: null, endedAt: null } as never)).toEqual({ label, tone })
  })
})
