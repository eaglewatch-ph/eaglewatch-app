import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'

const h = vi.hoisted(() => ({
  refresh: vi.fn(), push: vi.fn(), replace: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: h.push, replace: h.replace }),
  usePathname: () => '/dashboard/reports/securityassistant/critical-incident',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', () => ({ toast: h.toast }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  bulkUpdateIncidentStatus: vi.fn(), bulkReopenIncidents: vi.fn(), bulkResendIncidentEmail: vi.fn(),
  reassignIncidents: vi.fn(), getBulkCiRecipientPreview: vi.fn(),
}))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/assign-actions', () => ({
  assignIncident: vi.fn(), bulkAssignIncidents: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteIncidents: vi.fn() }))
vi.mock('@/components/reports/IncidentViewSheet', () => ({ default: () => null }))
vi.mock('@/components/reports/CiEmailPreviewDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/AssignOwnerDialog', () => ({ default: () => null }))
vi.mock('@/components/admin/bulk/ReassignDialog', () => ({ default: () => null }))
vi.mock('../IncidentTable', () => ({ default: () => null }))

import IncidentDashboard from '../IncidentDashboard'

beforeEach(() => {
  // jsdom has no matchMedia; useTableView reads it on mount (same stub as IncidentDashboard-reassign-refresh.test.tsx)
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})

function renderDashboard() {
  const props = {
    allRecords: [], totalIncidentCount: 0, isElevated: true, isAdmin: true, isSa: false,
    currentSaId: null, currentSaName: null, userId: 'u1', notificationEmails: 'a@x.com',
    assignableUsers: [], today: '2026-09-10', nowMs: Date.parse('2026-09-10T00:00:00Z'),
  } as unknown as React.ComponentProps<typeof IncidentDashboard>
  return render(<IncidentDashboard {...props} />)
}

describe('IncidentDashboard filter bar — every control has an accessible name (P3-20)', () => {
  it('names the search box and the risk select', () => {
    renderDashboard()
    expect(screen.getByRole('textbox', { name: 'Search incidents' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Filter by risk code' })).toBeTruthy()
  })

  it('groups the date range under "Incident Date" and names both ends', () => {
    renderDashboard()
    const group = screen.getByRole('group', { name: 'Incident Date' })
    expect(within(group).getByLabelText('Incident date from')).toHaveProperty('type', 'date')
    expect(within(group).getByLabelText('Incident date to')).toHaveProperty('type', 'date')
  })

  it('no longer renders a <label> that labels nothing', () => {
    const { container } = renderDashboard()
    const orphan = [...container.querySelectorAll('label')].find(
      (l) => l.textContent?.trim() === 'Incident Date' && !l.htmlFor && !l.querySelector('input,select,textarea'),
    )
    expect(orphan).toBeUndefined()
  })
})
