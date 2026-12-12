import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const getSaTodaySoundoffState = vi.fn()
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/soundoff-state', () => ({
  getSaTodaySoundoffState: (...a: unknown[]) => getSaTodaySoundoffState(...a),
}))

import DutyTodayCard from '../DutyTodayCard'

const ctx = { role: 'sa', viewerUserId: 'u1', employeeId: 'e1' } as unknown as RoleHomeContext

beforeEach(() => getSaTodaySoundoffState.mockReset())

describe('DutyTodayCard', () => {
  it('unavailable (fetched here) → "couldn\'t load" text, never "Start of Duty / Not sounded off today"', async () => {
    getSaTodaySoundoffState.mockResolvedValue({ state: 'unavailable', startedAt: null, endedAt: null })
    render(await DutyTodayCard({ ctx }))
    expect(screen.getByText(/Couldn.t load your duty status — reload the page\./)).toBeTruthy()
    expect(screen.getByText('status unknown')).toBeTruthy()
    expect(screen.queryByText(/Start of Duty/)).toBeNull()
    expect(screen.queryByText(/Not sounded off today/)).toBeNull()
    expect(document.querySelector('a[href="/dashboard/reports/securityassistant/soundoff/new"]')).not.toBeNull()
  })
  it('unavailable (pre-fetched by the page on ctx.sa) is the same', async () => {
    const pre = { ...ctx, sa: { todayState: { state: 'unavailable', startedAt: null, endedAt: null } } } as unknown as RoleHomeContext
    render(await DutyTodayCard({ ctx: pre }))
    expect(screen.getByText(/Couldn.t load your duty status/)).toBeTruthy()
    expect(getSaTodaySoundoffState).not.toHaveBeenCalled()
  })
  it('a real not_started still offers Start of Duty', async () => {
    getSaTodaySoundoffState.mockResolvedValue({ state: 'not_started', startedAt: null, endedAt: null })
    render(await DutyTodayCard({ ctx }))
    expect(screen.getByText(/Start of Duty/)).toBeTruthy()
    expect(screen.queryByText(/Couldn.t load/)).toBeNull()
  })
})
