import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const h = vi.hoisted(() => ({ writeParams: vi.fn(), replace: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: h.replace }),
  usePathname: () => '/dashboard/reports/securityassistant/critical-incident',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({ writeParams: h.writeParams, readParams: () => new URLSearchParams() }),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), message: vi.fn() } }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  bulkUpdateIncidentStatus: vi.fn(), bulkReopenIncidents: vi.fn(), bulkResendIncidentEmail: vi.fn(),
  reassignIncidents: vi.fn(), getBulkCiRecipientPreview: vi.fn(async () => ({ ok: false, error: 'x' })),
}))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/assign-actions', () => ({
  assignIncident: vi.fn(), bulkAssignIncidents: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteIncidents: vi.fn() }))
vi.mock('@/components/reports/CiEmailPreviewDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/AssignOwnerDialog', () => ({ default: () => null }))
vi.mock('@/components/admin/bulk/ReassignDialog', () => ({ default: () => null }))
// The sheet prints the prev/next order it was handed.
vi.mock('@/components/reports/IncidentViewSheet', () => ({
  default: (p: { open: boolean; orderedIds: string[] }) => (
    <output aria-label="sheet order">{p.open ? p.orderedIds.join(' ') : ''}</output>
  ),
}))
// Stands in for a column-sorted table: reports u3, u1, u4, u2 as its on-screen
// order (server order is u1..u4), and offers a "resort" to a second order (deliberately NOT the reverse — a reversed list gives the same range sets).
vi.mock('../IncidentTable', async () => {
  const { useEffect } = await import('react')
  const DISPLAY = ['u3', 'u1', 'u4', 'u2']
  const RESORTED = ['u2', 'u3', 'u4', 'u1']
  return {
    default: function MockIncidentTable(p: {
      rows: { id: string }[]
      onToggle?: (id: string, o?: { shift?: boolean }) => void
      onView?: (id: string) => void
      onOrderChange?: (ids: string[]) => void
    }) {
      const ids = p.rows.map((r) => r.id)
      const key = DISPLAY.filter((id) => ids.includes(id)).join(' ')
      const { onOrderChange } = p
      useEffect(() => { onOrderChange?.(key ? key.split(' ') : []) }, [key, onOrderChange])
      if (ids.length === 0) return null
      return (
        <div>
          <button type="button" onClick={() => onOrderChange?.(RESORTED.filter((id) => ids.includes(id)))}>resort</button>
          {ids.map((id) => (
            <span key={id}>
              <button type="button" onClick={() => p.onToggle?.(id)}>{`select-${id}`}</button>
              <button type="button" onClick={() => p.onToggle?.(id, { shift: true })}>{`shift-${id}`}</button>
              <button type="button" onClick={() => p.onView?.(id)}>{`view-${id}`}</button>
            </span>
          ))}
        </div>
      )
    },
  }
})

import IncidentDashboard from '../IncidentDashboard'

const row = (id: string) => ({
  id, incident_ref: id.toUpperCase(), risk_category: 'green', incident_type: null,
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', status: 'unresolved',
  review_status: 'pending', is_resolved: false, resolved_at: null, sa_id: null, detachments: null,
  security_assistants: null, assigned_to: null, owner: null, submitted_by: 'u9',
})
const RECORDS = ['u1', 'u2', 'u3', 'u4'].map(row) // server order

function renderDashboard() {
  const props = {
    allRecords: RECORDS, totalIncidentCount: RECORDS.length, isElevated: true, isAdmin: true, isSa: false,
    currentSaId: null, currentSaName: null, userId: 'admin1', notificationEmails: '',
    assignableUsers: [], today: '2026-09-10', nowMs: Date.parse('2026-09-10T00:00:00Z'),
  } as unknown as React.ComponentProps<typeof IncidentDashboard>
  return render(<IncidentDashboard {...props} />)
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

beforeEach(() => {
  vi.clearAllMocks()
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})

describe('IncidentDashboard follows the table’s on-screen order', () => {
  it('shift-click selects the range as displayed, not in server order', async () => {
    renderDashboard()
    click('select-u1'); click('shift-u2')
    // On screen: u3, u1, u4, u2 → u1..u2 is u1, u4, u2. Server order would give u1, u2.
    await waitFor(() => expect(screen.getByText('3 selected')).toBeInTheDocument())
  })

  it('re-sorting keeps the selection, and later ranges follow the new order', async () => {
    renderDashboard()
    click('select-u1')
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    click('resort') // now u2, u3, u4, u1
    // Only the display order changed: the dashboard keeps passing useRowSelection the SERVER-order ids,
    // so this assertion cannot tell an order-independent reset key from an order-dependent one. That
    // is pinned by the hook test (components/admin/bulk/useRowSelection.test.tsx, 're-sorting the same
    // rows keeps the selection'), which re-renders with the same ids in a different order.
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    click('select-u2'); click('shift-u1')
    // New order: u2..u1 = all four. The old on-screen order (u3, u1, u4, u2) would
    // give u1, u4, u2 (3); server order would give u1, u2 (2).
    await waitFor(() => expect(screen.getByText('4 selected')).toBeInTheDocument())
  })

  it('the quick-look sheet steps through the displayed order', async () => {
    renderDashboard()
    click('view-u1')
    await waitFor(() => expect(screen.getByLabelText('sheet order')).toHaveTextContent('u3 u1 u4 u2'))
  })

  it('opening the sheet writes ?view shallowly (no server round-trip, no router.replace)', async () => {
    renderDashboard()
    expect(h.writeParams).not.toHaveBeenCalled() // mount: URL already matches (no ?view)
    click('view-u1')
    await waitFor(() => expect(h.writeParams).toHaveBeenCalledTimes(1))
    const [mutate, opts] = h.writeParams.mock.calls[0] as [(q: URLSearchParams) => void, unknown]
    expect(opts).toEqual({ shallow: true })
    const q = new URLSearchParams('client=all')
    mutate(q)
    expect(q.get('view')).toBe('u1')
    expect(q.get('client')).toBe('all')
    expect(h.replace).not.toHaveBeenCalled()
  })
})
