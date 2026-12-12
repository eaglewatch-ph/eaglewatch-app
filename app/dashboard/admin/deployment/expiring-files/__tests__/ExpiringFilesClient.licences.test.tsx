import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// Licences tab: the tab link (after All records), the slot, and the cross-tab filter bar dropping its Guard picker there.
const h = vi.hoisted(() => ({ tab: 'licences', guardShown: [] as boolean[] }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/employees/documents', () => ({ deleteDocumentRecord: vi.fn(), getDocumentSignedUrl: vi.fn(), getEmployeeLicenseState: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(`tab=${h.tab}&month=2026-12&pending=0&from=2026-12-01`),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: (fn: (sp: URLSearchParams) => void) => { const sp = new URLSearchParams(); fn(sp); return `/x?${sp.toString()}` } }) }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('../ExpiringFilesFilterBar', () => ({ default: (p: { showGuardFilter?: boolean }) => { h.guardShown.push(p.showGuardFilter !== false); return null } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/SearchableSelect', () => ({ default: () => null }))
vi.mock('../AttachScansButton', () => ({ AttachScansButton: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('@/components/employees/DocumentRecordDialog', () => ({ DocumentRecordDialog: ({ trigger }: any) => <>{trigger ?? null}</> }))

import ExpiringFilesClient from '../ExpiringFilesClient'

function renderTab() {
  return render(
    <ExpiringFilesClient
      today="2026-11-14" rows={[]} total={0} page={1} perPage={25} perPageOptions={[25]}
      window="expiring" documentTypes={[]} sort={null}
      filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '', copy: '' }}
      exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
      licencesSlot={<p>licences slot</p>}
    />,
  )
}

afterEach(() => { cleanup(); h.guardShown = []; h.tab = 'licences' })

describe('ExpiringFilesClient Licences tab', () => {
  it('lights the Licences tab link, renders the slot and hides the Guard picker', () => {
    renderTab()
    const link = screen.getByRole('link', { name: 'Security Licences' })
    expect(link.getAttribute('href')).toContain('tab=licences')
    expect(link.getAttribute('aria-current')).toBe('page')
    expect(screen.getByText('licences slot')).toBeTruthy()
    expect(h.guardShown.every((v) => v === false)).toBe(true)
  })

  it('the tab link comes right after All records and carries no calendar filters (month / pending / from)', () => {
    renderTab()
    const names = screen.getAllByRole('link').map((l) => l.textContent)
    expect(names.indexOf('Security Licences')).toBe(names.indexOf('All Records') + 1)
    const href = screen.getByRole('link', { name: 'Security Licences' }).getAttribute('href')!
    expect(href).not.toContain('month=')
    expect(href).not.toContain('pending=')
    expect(href).not.toContain('from=')
  })

  // Catches: a screen reader user not being told which of the seven tabs is the current one (the lit look is only colour).
  it('the tab row is a navigation landmark and only the current tab says aria-current="page"', () => {
    renderTab()
    const nav = screen.getByRole('navigation', { name: '201 Files Audit sections' })
    const current = Array.from(nav.querySelectorAll('a')).filter((a) => a.getAttribute('aria-current') === 'page')
    expect(current.map((a) => a.textContent)).toEqual(['Security Licences'])
  })

  it('on another tab the slot is gone and the Guard picker is back', () => {
    h.tab = 'overview'
    renderTab()
    expect(screen.queryByText('licences slot')).toBeNull()
    expect(screen.getByRole('link', { name: 'Security Licences' }).getAttribute('aria-current')).toBeNull()
    expect(h.guardShown.every((v) => v === true)).toBe(true)
  })
})
