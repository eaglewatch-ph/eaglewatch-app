import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import StatusSection from '@/components/admin/queue-page/StatusSection'
import { BulkSelectionProvider } from '@/components/admin/queue-page/BulkSelectionContext'
import type { ColumnDef, MobileFieldsConfig, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'

let mockSearchParams = new URLSearchParams('')
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => mockSearchParams,
  usePathname: () => '/dashboard/admin/test',
}))

type Row = { id: string; status: string; name: string }
const taxonomy: StatusTaxonomyEntry = { id: 'pending', label: 'Pending', tone: 'pending' }
const columns: ColumnDef<Row>[] = [
  { id: 'name', label: 'Name', render: (r) => <span>{r.name}</span> },
  { id: 'status', label: 'Status', render: (r) => <span>{r.status}</span> },
]
const mobileFields: MobileFieldsConfig<Row> = {
  primary: (r) => <span>{r.name}</span>,
  secondary: () => null,
}
const rows: Row[] = [
  { id: 'a', status: 'pending', name: 'Alpha' },
  { id: 'b', status: 'pending', name: 'Bravo' },
]

function renderSection(overrides: Partial<React.ComponentProps<typeof StatusSection<Row>>> = {}) {
  return render(
    <BulkSelectionProvider bulkMode={false}>
      <StatusSection<Row>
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
        mobileView="table"
        {...overrides}
      />
    </BulkSelectionProvider>,
  )
}

beforeEach(() => { cleanup() })

describe('StatusSection syncingRowIds — desktop table row', () => {
  it('applies dim + aria-busy + pointer-events-none to the matching row only', () => {
    renderSection({ syncingRowIds: new Set(['a']) })
    const rowA = document.querySelector('tr[data-row-focus="a"]')!
    const rowB = document.querySelector('tr[data-row-focus="b"]')!
    expect(rowA.getAttribute('aria-busy')).toBe('true')
    expect(rowA.className).toContain('opacity-50')
    expect(rowA.className).toContain('pointer-events-none')
    expect(rowA.className).toContain('motion-safe:animate-pulse')
    expect(rowB.getAttribute('aria-busy')).not.toBe('true')
    expect(rowB.className).not.toContain('opacity-50')
  })

  it('applies nothing when syncingRowIds is absent', () => {
    renderSection()
    const rowA = document.querySelector('tr[data-row-focus="a"]')!
    expect(rowA.getAttribute('aria-busy')).not.toBe('true')
    expect(rowA.className).not.toContain('opacity-50')
  })
})

describe('StatusSection syncingRowIds — card path', () => {
  it('applies dim + aria-busy to the matching card only', () => {
    renderSection({ syncingRowIds: new Set(['a']), mobileView: 'card' })
    const cardA = document.querySelector('[data-card-id="a"]')!
    const cardB = document.querySelector('[data-card-id="b"]')!
    expect(cardA.getAttribute('aria-busy')).toBe('true')
    expect(cardA.className).toContain('opacity-50')
    expect(cardA.className).toContain('pointer-events-none')
    expect(cardA.className).toContain('motion-safe:animate-pulse')
    expect(cardB.getAttribute('aria-busy')).not.toBe('true')
  })
})
