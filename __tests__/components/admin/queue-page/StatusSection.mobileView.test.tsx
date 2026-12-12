// __tests__/components/admin/queue-page/StatusSection.mobileView.test.tsx
//
// Verifies that the mobileView prop correctly gates which element is visible
// on mobile vs the desktop table. Uses the existing harness pattern from
// StatusSection.expanded.test.tsx.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import StatusSection from '@/components/admin/queue-page/StatusSection'
import { BulkSelectionProvider } from '@/components/admin/queue-page/BulkSelectionContext'
import type { ColumnDef, MobileFieldsConfig, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/dashboard/admin/test',
}))

type Row = { id: string; name: string }
const taxonomy: StatusTaxonomyEntry = { id: 'pending', label: 'Pending', tone: 'pending' }
const columns: ColumnDef<Row>[] = [
  { id: 'name', label: 'Name', render: (r) => <span>{r.name}</span> },
]
const mobileFields: MobileFieldsConfig<Row> = {
  primary: (r) => <span>{r.name}</span>,
  secondary: () => <span>secondary</span>,
}
const rows: Row[] = [{ id: 'r1', name: 'Alpha' }]

function renderSection(mobileView?: 'card' | 'table') {
  return render(
    <BulkSelectionProvider bulkMode={false}>
      <StatusSection
        taxonomy={taxonomy}
        rows={rows}
        totalRows={rows.length}
        page={1}
        perPage={20}
        prevHref={null}
        nextHref={null}
        onPerPageChange={() => {}}
        columns={columns}
        mobileFields={mobileFields}
        getRowId={(r) => r.id}
        hasFilters={false}
        mobileView={mobileView}
      />
    </BulkSelectionProvider>,
  )
}

beforeEach(cleanup)
afterEach(cleanup)

describe('StatusSection — mobileView prop', () => {
  it('default (undefined / card): table wrapper has "hidden" class; mobile cards wrapper lacks "hidden"', () => {
    const { container } = renderSection()
    const tableWrapper = container.querySelector('div[class*="md:block"]') as HTMLElement
    expect(tableWrapper).toBeInTheDocument()
    // In card mode the table wrapper includes 'hidden' for mobile
    expect(tableWrapper.className).toMatch(/hidden/)

    // The mobile cards div has md:hidden and NOT a leading standalone 'hidden'
    const cardsWrapper = container.querySelector('div[class*="md:hidden"]') as HTMLElement
    expect(cardsWrapper).toBeInTheDocument()
    // Should NOT start with 'hidden ' (no leading hidden class)
    expect(cardsWrapper.className).not.toMatch(/^hidden /)
  })

  it('mobileView="card": same as default — table hidden on mobile, cards visible', () => {
    const { container } = renderSection('card')
    const tableWrapper = container.querySelector('div[class*="md:block"]') as HTMLElement
    expect(tableWrapper.className).toMatch(/hidden/)

    const cardsWrapper = container.querySelector('div[class*="md:hidden"]') as HTMLElement
    expect(cardsWrapper.className).not.toMatch(/^hidden /)
  })

  it('mobileView="table": table wrapper has "block" class (visible on mobile); cards wrapper starts with "hidden"', () => {
    const { container } = renderSection('table')
    // In table mode the wrapper starts with 'block overflow-x-auto'
    const tableWrapper = container.querySelector('div[class*="md:block"]') as HTMLElement
    expect(tableWrapper).toBeInTheDocument()
    expect(tableWrapper.className).toMatch(/\bblock\b/)
    // Should NOT have a leading 'hidden' for mobile
    expect(tableWrapper.className).not.toMatch(/^hidden/)

    // Cards wrapper should start with 'hidden'
    const cardsWrapper = container.querySelector('div[class*="md:hidden"]') as HTMLElement
    expect(cardsWrapper).toBeInTheDocument()
    expect(cardsWrapper.className).toMatch(/^hidden/)
  })

  it('table uses w-max class (for horizontal mobile scroll) regardless of mobileView', () => {
    const { container } = renderSection('table')
    const table = container.querySelector('table')
    expect(table).toBeInTheDocument()
    expect(table!.className).toContain('w-max')
  })
})
