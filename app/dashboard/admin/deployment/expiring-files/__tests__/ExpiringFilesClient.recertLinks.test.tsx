import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The in-row "Recert overdue" / "Recert due soon" pills link to the Training tab. Like every other tab link they must drop the
// calendar-only filters (docs / pending / from), which the Training tab does not read.
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/employees/documents', () => ({
  deleteDocumentRecord: vi.fn(),
  getDocumentSignedUrl: vi.fn(),
  getEmployeeLicenseState: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('tab=records&docs=nbi&pending=1&from=2026-11-01&detachment=d9'),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
// Same shape as the real hrefWith: current query, mutated, appended to the pathname.
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    writeParams: vi.fn(),
    hrefWith: (mutate: (sp: URLSearchParams) => void) => {
      const sp = new URLSearchParams('tab=records&docs=nbi&pending=1&from=2026-11-01&detachment=d9')
      mutate(sp)
      return `/x?${sp.toString()}`
    },
  }),
}))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('../ExpiringFilesFilterBar', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/SearchableSelect', () => ({ default: () => null }))
vi.mock('../AttachScansButton', () => ({ AttachScansButton: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('@/components/employees/DocumentRecordDialog', () => ({ DocumentRecordDialog: ({ trigger }: any) => <>{trigger ?? null}</> }))

import ExpiringFilesClient from '../ExpiringFilesClient'

const row = (id: string) => ({
  id, employeeId: `e-${id}`, employeeName: `Emp ${id}`, guardCode: null, status: null, photoUrl: null,
  detachment: 'Det X', awol_notice_sequence: null, typeLabel: 'Security License', documentTypeId: 't1',
  number: null, issueDate: null, expiryDate: '2026-12-01', filePath: null, fileName: null, remarks: null,
  pendingRenewalId: null, licenseExpiryDate: null,
})

afterEach(cleanup)

describe('recert pills link to the Training tab without the calendar-only filters', () => {
  it('both pills carry tab=training and drop docs / pending / from, keeping the shared scope', () => {
    render(
      <ExpiringFilesClient
        today="2026-11-05" rows={[row('a'), row('b')]} total={2} page={1} perPage={25} perPageOptions={[25]}
        window="expiring" documentTypes={[]} sort={null}
        recertByEmployee={{ 'e-a': 'overdue', 'e-b': 'due_soon' }}
        filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '' }}
        exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
      />,
    )
    for (const name of ['Recert overdue', 'Recert due']) {
      const href = screen.getAllByText(name)[0].closest('a')?.getAttribute('href') ?? ''
      const qs = new URLSearchParams(href.slice(href.indexOf('?') + 1))
      expect(qs.get('tab')).toBe('training')
      expect(qs.get('detachment')).toBe('d9')
      for (const p of ['docs', 'pending', 'from']) expect(qs.has(p)).toBe(false)
    }
  })
})
