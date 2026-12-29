// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

const m = vi.hoisted(() => ({ load: vi.fn(), own: vi.fn() }))
vi.mock('@/lib/seven-day/reasons-to-file', () => ({ loadReasonsToFile: m.load }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'user-1' }), findEmployeeIdForUserRead: m.own }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canViewSection: () => true, canEditSection: () => true }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))

import { ReasonsToFile } from '../ReasonsToFile'

const show = async (roles: string[]) => render(<>{await ReasonsToFile({ roles })}</>)

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  m.own.mockResolvedValue({ employeeId: 'emp-1', readFailed: false })
  m.load.mockResolvedValue({ ok: true, data: [{ client: 'mcdonalds', cases: 7, days: 19 }] })
})

describe('ReasonsToFile', () => {
  // A zero or a number after a failed read tells the SA nothing, or the wrong thing, is waiting.
  it('says the reasons could not be counted, with no number and both pages', async () => {
    m.load.mockResolvedValue({ error: 'could not load' })
    const { container } = await show(['sa'])
    expect(screen.getByText('The 7th-day duty reasons could not be counted.')).toBeTruthy()
    expect(container.textContent?.replaceAll('7th', '')).not.toMatch(/\d/)
    expect(screen.getAllByRole('link')).toHaveLength(2)
  })

  // A supervisor cannot file a reason: the card would send them to a page with nothing to do.
  it('reads nothing for a supervisor without the SA role', async () => {
    const { container } = await show(['supervisor'])
    expect(container.textContent).toBe('')
    expect(m.load).not.toHaveBeenCalled()
  })

  // Counted over an admin's company-wide reading, the number would not be their own work nor match the linked list.
  it('counts an admin who is also an SA by their own sites and links to that list', async () => {
    await show(['admin', 'sa'])
    expect(m.load).toHaveBeenCalledWith('emp-1')
    const link = screen.getByRole('link')
    expect(link.getAttribute('href')).toBe('/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?sa=emp-1')
    expect(link.textContent).toContain('7 cases need a 7th-day duty reason')
    expect(link.textContent).toContain("19 days, McDonald's")
  })

  it('renders nothing when nothing is waiting', async () => {
    m.load.mockResolvedValue({ ok: true, data: [] })
    expect((await show(['sa'])).container.innerHTML).toBe('')
  })
})
