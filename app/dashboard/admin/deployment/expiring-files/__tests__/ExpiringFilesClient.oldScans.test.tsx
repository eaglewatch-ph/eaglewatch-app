import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// Old Scans tab (moved from Human Resources; needs Human Resources view): the tab link, the slot, and the cross-tab filter bar staying out of its way.
const h = vi.hoisted(() => ({ tab: 'old-scans', bar: 0 }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/employees/documents', () => ({ deleteDocumentRecord: vi.fn(), getDocumentSignedUrl: vi.fn(), getEmployeeLicenseState: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(`tab=${h.tab}`),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: (fn: (sp: URLSearchParams) => void) => { const sp = new URLSearchParams(); fn(sp); return `/x?${sp.toString()}` } }) }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('../ExpiringFilesFilterBar', () => ({ default: () => { h.bar += 1; return null } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/SearchableSelect', () => ({ default: () => null }))
vi.mock('../AttachScansButton', () => ({ AttachScansButton: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('@/components/employees/DocumentRecordDialog', () => ({ DocumentRecordDialog: ({ trigger }: any) => <>{trigger ?? null}</> }))

import ExpiringFilesClient from '../ExpiringFilesClient'

function renderTab(withSlot = true, canViewOldScans = true) {
  return render(
    <ExpiringFilesClient
      today="2026-11-14" rows={[]} total={0} page={1} perPage={25} perPageOptions={[25]}
      window="expiring" documentTypes={[]} sort={null}
      filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '', copy: '' }}
      exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
      oldScansSlot={withSlot ? <p>old scans slot</p> : undefined}
      canViewOldScans={canViewOldScans}
    />,
  )
}

afterEach(() => { cleanup(); h.bar = 0; h.tab = 'old-scans' })

describe('ExpiringFilesClient Old Scans tab', () => {
  it('shows the Old Scans tab link (lit) and renders the slot on ?tab=old-scans, without the cross-tab filter bar', () => {
    renderTab()
    const link = screen.getByRole('link', { name: 'Old Scans' })
    expect(link.getAttribute('href')).toContain('tab=old-scans')
    expect(link.getAttribute('aria-current')).toBe('page')
    expect(screen.getByText('old scans slot')).toBeTruthy()
    expect(h.bar).toBe(0)
  })

  it('keeps the tab link on other tabs but not the slot, and the filter bar is back', () => {
    h.tab = 'overview'
    renderTab()
    const link = screen.getByRole('link', { name: 'Old Scans' })
    expect(link.getAttribute('aria-current')).toBeNull()
    expect(screen.queryByText('old scans slot')).toBeNull()
    expect(h.bar).toBeGreaterThan(0)
  })

  it('hides the tab link without Human Resources view, and a typed ?tab=old-scans falls back to the default tab (filter bar back, no slot)', () => {
    renderTab(true, false)
    expect(screen.queryByRole('link', { name: 'Old Scans' })).toBeNull()
    expect(screen.queryByText('old scans slot')).toBeNull()
    expect(screen.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page')
    expect(h.bar).toBeGreaterThan(0)
  })
})
