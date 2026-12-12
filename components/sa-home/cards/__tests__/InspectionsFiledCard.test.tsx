import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const getSaInspectionsFiled = vi.fn()
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/inspections-filed', () => ({
  getSaInspectionsFiled: (...a: unknown[]) => getSaInspectionsFiled(...a),
}))

import InspectionsFiledCard from '../InspectionsFiledCard'

const ctx = { role: 'sa', viewerUserId: 'u1', employeeId: 'e1' } as unknown as RoleHomeContext

beforeEach(() => getSaInspectionsFiled.mockReset())

describe('InspectionsFiledCard', () => {
  it('unavailable → hero "—", amber "not a zero" text, never "0 filed"', async () => {
    getSaInspectionsFiled.mockResolvedValue({ ok: false })
    render(await InspectionsFiledCard({ ctx }))
    expect(screen.getByText(/Couldn.t load your inspections — this is not a zero\./)).toBeTruthy()
    expect(screen.getByText('—')).toBeTruthy()
    expect(screen.queryByText(/No inspections filed/)).toBeNull()
  })
  it('a real zero still reads "No inspections filed this period."', async () => {
    getSaInspectionsFiled.mockResolvedValue({ ok: true, total: 0 })
    render(await InspectionsFiledCard({ ctx }))
    expect(screen.getByText('No inspections filed this period.')).toBeTruthy()
    expect(screen.queryByText(/not a zero/)).toBeNull()
  })
  it('a real count is shown', async () => {
    getSaInspectionsFiled.mockResolvedValue({ ok: true, total: 3 })
    render(await InspectionsFiledCard({ ctx }))
    expect(screen.getByText('3 inspections filed this period.')).toBeTruthy()
  })
})
