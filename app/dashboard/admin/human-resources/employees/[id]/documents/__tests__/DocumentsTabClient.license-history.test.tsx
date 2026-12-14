import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

// The licence history block belongs to the employee, not to a Security License record: it renders after the documents table
// whether or not such a record exists.
vi.mock('@/components/cards/responsive-table', async () => (await import('@/__tests__/helpers/responsive-table-desktop')).desktopOnly())
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/employees/documents', () => ({ deleteDocumentRecord: vi.fn(), getDocumentSignedUrl: vi.fn(), syncLicenseFromRecord: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/components/employees/DocumentRecordDialog', () => ({ DocumentRecordDialog: ({ trigger }: { trigger: React.ReactNode }) => <>{trigger}</> }))
vi.mock('@/components/employees/BulkAttachDocumentsDialog', () => ({ BulkAttachDocumentsDialog: ({ trigger }: { trigger: React.ReactNode }) => <>{trigger}</> }))

import DocumentsTabClient from '../DocumentsTabClient'
import type { LicenseHistory } from '../queries'

const history: LicenseHistory = {
  ok: true, since: '2026-10-01T00:00:00Z',
  rows: [{ id: '1', oldExpiry: '2026-03-01', newExpiry: '2028-03-01', writer: 'import', ledgerConflicted: false, changedAt: '2026-11-12T03:00:00Z', recordedAt: '2026-11-12T03:00:01Z' }],
}
const tab = (extra: Record<string, unknown>) =>
  render(<DocumentsTabClient employeeId="e1" today="2026-11-05" documentTypes={[]} records={[]} audit={[]} canEdit licenseExpiry="2028-03-01" licenseGeneration={null} {...extra} />)

afterEach(cleanup)

describe('DocumentsTabClient — licence history block', () => {
  it('renders with NO Security License record at all, and expands to the change rows', () => {
    tab({ licenseHistory: history })
    fireEvent.click(screen.getByRole('button', { name: /Licence history \(1\)/ }))
    expect(screen.getByText('Excel import')).toBeTruthy()
  })

  it('comes after the documents table and before the audit history', () => {
    tab({ licenseHistory: history })
    const lic = screen.getByRole('button', { name: /Licence history/ })
    const audit = screen.getByRole('button', { name: /Audit history/ })
    expect(lic.compareDocumentPosition(audit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(document.querySelector('table')!.compareDocumentPosition(lic) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('an unavailable log shows the fixed text', () => {
    tab({ licenseHistory: { ok: false, error: 'Licence history unavailable' } })
    expect(screen.getByRole('status').textContent).toBe('Licence history unavailable')
  })

  it('no history prop, no block', () => {
    tab({})
    expect(screen.queryByRole('button', { name: /Licence history/ })).toBeNull()
  })
})
