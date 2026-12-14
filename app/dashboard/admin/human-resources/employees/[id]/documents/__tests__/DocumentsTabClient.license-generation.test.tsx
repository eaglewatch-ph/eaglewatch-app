import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { ReactNode } from 'react'

// The licence VERSION (employees.license_generation) the tab already loads is handed to BOTH record dialogs (Add and each row's Edit):
// the dialog freezes it at open and a Security License file save forwards it (#1869 / #1871). Unknown (undefined) stays unknown.
vi.mock('@/components/cards/responsive-table', async () => (await import('@/__tests__/helpers/responsive-table-desktop')).desktopOnly())
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/employees/documents', () => ({
  deleteDocumentRecord: vi.fn(),
  getDocumentSignedUrl: vi.fn(),
  syncLicenseFromRecord: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/components/employees/DocumentRecordDialog', () => ({
  DocumentRecordDialog: ({ record, licenseGeneration, trigger }: { record?: { id: string }; licenseGeneration: unknown; trigger: ReactNode }) => (
    <>
      {trigger}
      <span data-testid={record ? `edit-${record.id}` : 'add'} data-generation={JSON.stringify(licenseGeneration ?? null)} />
    </>
  ),
}))
vi.mock('@/components/employees/BulkAttachDocumentsDialog', () => ({
  BulkAttachDocumentsDialog: ({ trigger }: { trigger: ReactNode }) => <>{trigger}</>,
}))

import DocumentsTabClient from '../DocumentsTabClient'

const GEN = '11111111-1111-4111-8111-111111111111'
const types = [
  { id: 't3', key: 'security_license', label: 'Security License', default_validity_months: null, requires_expiry: false, is_required: false, applies_to: 'all', reminder_days: [], sort_order: 2, is_active: true },
]
const records = [{
  id: 'r3', employee_id: 'e1', document_type_id: 't3', document_number: 'L-333', issue_date: null, expiry_date: '2029-03-01',
  file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null,
}]
const generationOf = (id: string) => JSON.parse(screen.getByTestId(id).getAttribute('data-generation')!)
function renderTab(extra: Record<string, unknown>) {
  return render(
    <DocumentsTabClient employeeId="e1" today="2026-11-05" documentTypes={types as never} records={records as never} audit={[]} canEdit {...extra} />,
  )
}

afterEach(cleanup)

describe('DocumentsTabClient — licence version for the record dialogs', () => {
  it('hands the loaded token to the Add dialog and every Edit dialog', () => {
    renderTab({ licenseExpiry: '2029-03-01', licenseGeneration: GEN })
    expect(generationOf('add')).toEqual({ known: true, value: GEN })
    expect(generationOf('edit-r3')).toEqual({ known: true, value: GEN })
  })

  it('no licence on file (null token) is a known null, not unknown', () => {
    renderTab({ licenseExpiry: null, licenseGeneration: null })
    expect(generationOf('add')).toEqual({ known: true, value: null })
    expect(generationOf('edit-r3')).toEqual({ known: true, value: null })
  })

  it('an unreadable employee row (token undefined) stays unknown on both dialogs', () => {
    renderTab({})
    expect(generationOf('add')).toEqual({ known: false })
    expect(generationOf('edit-r3')).toEqual({ known: false })
  })
})
