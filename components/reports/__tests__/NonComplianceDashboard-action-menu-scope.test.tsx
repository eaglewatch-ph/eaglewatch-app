// The Action menu (reason / For Discipline / Approve) renders only for rows at detachments in the viewer's WRITE scope
// (`writableDetachmentIds`; null = the admin tier, everywhere; [] = nothing, the fail-closed answer of a failed lookup), in the
// duty-warning panel and in the deviation tables alike, and carries rowDate + clientKind into the payload.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/nc',
  useSearchParams: () => new URLSearchParams(''),
}))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/noncompliance-actions', () => ({
  loadNonCompliancePage: vi.fn(),
  exportNonComplianceBatch: vi.fn(),
}))
vi.mock('@/lib/export-xlsx', () => ({ exportRowsToXlsx: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../DeviationActionMenu', () => ({
  default: ({ payload }: { payload: Record<string, unknown> }) => (
    <span data-testid="menu" data-payload={JSON.stringify(payload)} />
  ),
}))

import NonComplianceDashboard, { type DeviationRow } from '../NonComplianceDashboard'

const ROW_OWN: DeviationRow & { kind: 'late_start' } = {
  id: 'late_start:g1:2026-10-01', guardId: 'g1', guardName: 'Guard One', guardCode: 'C1',
  detachmentId: 'd-own', detachmentName: 'Own Store', saId: null, saName: null,
  date: '2026-10-01', time: null, shift: null, kind: 'late_start',
}
const ROW_OTHER = { ...ROW_OWN, id: 'late_start:g2:2026-10-02', guardId: 'g2', guardName: 'Guard Two', detachmentId: 'd-other', detachmentName: 'Other Store', date: '2026-10-02' }
const WARN = (over: Record<string, unknown>) => ({
  guardId: 'g3', guardName: 'Guard Three', guardCode: 'C3', detachmentId: 'd-own', detachmentName: 'Own Store',
  saName: null, currentStreak: 6, latestWorkDate: '2026-10-05', shift: 'DS', ...over,
})

function renderDashboard(writableDetachmentIds: string[] | null, clientKind: 'mcdonalds' | 'planet-sports' = 'mcdonalds', lateStartUncheckedStores: number | null = null) {
  return render(
    <NonComplianceDashboard
      clientKind={clientKind}
      summary={{
        totals: { attendance: 2, uir: 0, inspection: 0 },
        kindCounts: { attendance: { late_start: 2 }, uir: {}, inspection: {} },
        leaders: { attendance: {}, uir: {}, inspection: {} },
      }}
      pages={{ attendance: { total: 2, rows: [ROW_OWN, ROW_OTHER] }, uir: { total: 0, rows: [] }, inspection: { total: 0, rows: [] } }}
      allStart={null}
      search=""
      dutyWarnings={[WARN({}), WARN({ guardId: 'g4', guardName: 'Guard Four', detachmentId: 'd-other', currentStreak: 5, latestWorkDate: '2026-10-04' })]}
      lateStartUncheckedStores={lateStartUncheckedStores}
      saOptions={[]}
      detachments={[]}
      isAdmin
      canApprove
      writableDetachmentIds={writableDetachmentIds}
      currentSaFilter={null}
      currentDetachment=""
      currentGuard=""
      periodStart="2026-10-01"
      periodEnd="2026-10-31"
      today="2026-10-06"
    />,
  )
}

const payloads = () => screen.queryAllByTestId('menu').map((e) => JSON.parse(e.getAttribute('data-payload') ?? '{}'))

beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
})
afterEach(cleanup)

describe('NonComplianceDashboard — Action menu follows the write scope', () => {
  it('shows menus only for rows (warnings and tables) inside the writable detachments', () => {
    renderDashboard(['d-own'])
    const detachments = payloads().map((p) => p.detachmentId)
    expect(detachments.length).toBe(2) // one warning + one attendance row
    expect(new Set(detachments)).toEqual(new Set(['d-own']))
  })

  it('shows menus at every row for null (admin tier)', () => {
    renderDashboard(null)
    expect(payloads().map((p) => p.detachmentId).sort()).toEqual(['d-other', 'd-other', 'd-own', 'd-own'])
  })

  it('shows no menu at all for [] (failed scope lookup fails closed)', () => {
    renderDashboard([])
    expect(screen.queryAllByTestId('menu')).toHaveLength(0)
  })

  it('shows no menu on a row whose detachment is outside the scope', () => {
    renderDashboard(['d-unrelated'])
    expect(screen.queryAllByTestId('menu')).toHaveLength(0)
  })

  it('carries rowDate (row date; the latest work date for a warning) and the page client kind into the payload', () => {
    renderDashboard(null, 'planet-sports')
    const byKey = Object.fromEntries(payloads().map((p) => [p.deviationKey, p]))
    expect(byKey['late_start:g1:2026-10-01']).toMatchObject({ rowDate: '2026-10-01', clientKind: 'planet-sports', guardId: 'g1', detachmentId: 'd-own' })
    expect(byKey['warning:duty:g3:2026-10-05']).toMatchObject({ rowDate: '2026-10-05', clientKind: 'planet-sports', guardId: 'g3' })
    expect(byKey['warning:duty:g4:2026-10-04']).toMatchObject({ rowDate: '2026-10-04' })
  })

  it('no longer sends a client-side category / kind (the database derives them)', () => {
    renderDashboard(null)
    for (const p of payloads()) {
      expect(p).not.toHaveProperty('category')
      expect(p).not.toHaveProperty('kind')
    }
  })
})

describe('NonComplianceDashboard — late-start coverage note', () => {
  it('says how many stores are not checked and links to THIS client\'s Sound-off tab, where the shift-times editor lives (not the Store Shifts redirect, and a Planet Sports page must not send people to the McDonald\'s tab)', () => {
    renderDashboard(null, 'planet-sports', 2)
    expect(screen.getByTestId('late-start-unchecked-note')).toHaveTextContent("Late start isn't checked at 2 stores with no saved shift times.")
    expect(screen.getByRole('link', { name: 'Save them on the Sound-off tab' })).toHaveAttribute('href', '/dashboard/reports/securityassistant/planet-sports/soundoff')
    expect(screen.getByTestId('late-start-unchecked-note')).toHaveTextContent('or ask an admin to.')
    cleanup()
    renderDashboard(null, 'mcdonalds', 1)
    expect(screen.getByTestId('late-start-unchecked-note')).toHaveTextContent('at 1 store with')
  })

  it('shows no note for 0 stores or when the count is unknown (a failed read)', () => {
    renderDashboard(null, 'mcdonalds', 0)
    expect(screen.queryByTestId('late-start-unchecked-note')).toBeNull()
    cleanup()
    renderDashboard(null, 'mcdonalds', null)
    expect(screen.queryByTestId('late-start-unchecked-note')).toBeNull()
  })
})
