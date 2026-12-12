// __tests__/components/admin/queue-page/StatusSection.a11y.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import StatusSection from '@/components/admin/queue-page/StatusSection'
import { BulkSelectionProvider } from '@/components/admin/queue-page/BulkSelectionContext'
import type { ColumnDef, MobileFieldsConfig, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'

let mockSearchParams = new URLSearchParams('')
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => mockSearchParams,
  usePathname: () => '/dashboard/admin/test',
}))

type Row = { id: string; status: string }
const taxonomy: StatusTaxonomyEntry = { id: 'active', label: 'Active', tone: 'approved' }
const columns: ColumnDef<Row>[] = [{ id: 'id', label: 'ID', render: (r) => r.id }]
const mobileFields: MobileFieldsConfig<Row> = { primary: (r) => r.id, secondary: () => null }

function renderSection() {
  return render(
    <BulkSelectionProvider bulkMode={false}>
      <StatusSection
        taxonomy={taxonomy}
        rows={[{ id: 'a', status: 'active' }]}
        totalRows={1}
        page={1}
        perPage={25}
        prevHref={null}
        nextHref={null}
        onPerPageChange={() => {}}
        columns={columns}
        mobileFields={mobileFields}
        getRowId={(r) => r.id}
        hasFilters={false}
      />
    </BulkSelectionProvider>,
  )
}

beforeEach(() => { mockSearchParams = new URLSearchParams('') })
afterEach(cleanup)

describe('StatusSection disclosure a11y', () => {
  it('exposes aria-expanded + aria-controls wired to the section body id', () => {
    const { container } = renderSection()
    // The section toggle is the FIRST button in the <header> — it carries
    // aria-expanded. The Refresh button in the same header is second.
    const header = container.querySelector('header')!
    const toggle = header.querySelector('button[aria-expanded]') as HTMLElement
    expect(toggle).toBeInTheDocument()
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const controls = toggle.getAttribute('aria-controls')
    expect(controls).toBeTruthy()
    expect(document.getElementById(controls!)).toBeInTheDocument()
  })

  it('flips aria-expanded to false when collapsed', () => {
    const { container } = renderSection()
    const header = container.querySelector('header')!
    const toggle = header.querySelector('button[aria-expanded]') as HTMLElement
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
  })
})
