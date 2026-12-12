import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest'
import { render, cleanup } from '@testing-library/react'

// Owner decision 2026-10-06: a flagged-inspection row whose loader gave it no
// href (the viewer cannot open the McDonald's / Planet Sports inspection page)
// renders as text, never as a link that would 404. A row WITH an href keeps its
// link, and other rows' links are untouched.

vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/x',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/reports/DeviationActionMenu', () => ({ default: () => null }))
vi.mock('@/lib/export-xlsx', () => ({ exportRowsToXlsx: vi.fn() }))

import NonComplianceDashboard, { type InspectionDeviation } from '../NonComplianceDashboard'
import EmployeeDeviationsClient from '@/app/dashboard/employees/[id]/deviations/EmployeeDeviationsClient'

const INSPECTION_HREF = '/dashboard/reports/securityassistant/mcdonalds/inspection/insp-1'

function row(href: string | undefined): InspectionDeviation {
  return {
    id: 'insp-haircut:insp-1', kind: 'haircut', guardId: null, guardName: 'Juan Dela Cruz', guardCode: 'G-1',
    detachmentId: 'd1', detachmentName: 'Store One', saId: null, saName: 'Ana SA',
    date: '2026-10-01', time: '10:00', shift: null, href,
  }
}

const inspectionLinks = (c: HTMLElement) => c.querySelectorAll(`a[href*="/inspection/"]`)

// jsdom has no matchMedia; PeriodFilterChips reads it.
beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
})
afterEach(cleanup)

describe('NonComplianceDashboard — flagged inspection rows', () => {
  // The tables are server-paged now: the page hands down page 1 of each table and the summary counts.
  const props = {
    clientKind: 'mcdonalds' as const, allStart: null, search: '',
    dutyWarnings: [], saOptions: [], detachments: [],
    isAdmin: true, canApprove: true, writableDetachmentIds: null, currentSaFilter: null, currentDetachment: '', currentGuard: '',
    periodStart: '2026-10-01', periodEnd: '2026-10-31', today: '2026-10-06',
  }

  const withInspection = (r: InspectionDeviation) => ({
    summary: {
      totals: { attendance: 0, uir: 0, inspection: 1 },
      kindCounts: { attendance: {}, uir: {}, inspection: { haircut: 1 } },
      leaders: { attendance: {}, uir: {}, inspection: {} },
    },
    pages: { attendance: { total: 0, rows: [] }, uir: { total: 0, rows: [] }, inspection: { total: 1, rows: [r] } },
  })

  it('links the row when it has an href', () => {
    const { container } = render(<NonComplianceDashboard {...props} {...withInspection(row(INSPECTION_HREF))} />)
    expect(inspectionLinks(container)).toHaveLength(1)
  })

  it('renders the row as text, with no inspection link, when it has no href', () => {
    const { container, getAllByText } = render(<NonComplianceDashboard {...props} {...withInspection(row(undefined))} />)
    expect(inspectionLinks(container)).toHaveLength(0)
    expect(getAllByText('Juan Dela Cruz').length).toBeGreaterThan(0)
    expect(getAllByText(/Haircut/i).length).toBeGreaterThan(0)
  })
})

describe('EmployeeDeviationsClient — flagged inspection rows', () => {
  const props = {
    attendance: [], uir: [],
    periodStart: '2026-10-01', periodEnd: '2026-10-31', today: '2026-10-06',
  }

  it('links the row when it has an href', () => {
    const { container } = render(<EmployeeDeviationsClient {...props} inspection={[row(INSPECTION_HREF)]} />)
    expect(inspectionLinks(container)).toHaveLength(1)
  })

  it('renders the row as text, with no inspection link, when it has no href', () => {
    const { container, getAllByText } = render(<EmployeeDeviationsClient {...props} inspection={[row(undefined)]} />)
    expect(inspectionLinks(container)).toHaveLength(0)
    expect(getAllByText(/Haircut/i).length).toBeGreaterThan(0)
  })
})
