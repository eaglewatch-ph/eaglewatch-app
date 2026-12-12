// __tests__/components/admin/queue-page/StatusSection.expanded.test.tsx
//
// Covers the optional `expandedContent` row-expansion behavior on
// StatusSection. Adds a Gmail-style inline expanded panel below a row when
// the consumer passes `expandedContent`. URL-persisted via `?row=<id>`,
// dismissable via Escape, a11y via aria-expanded + role=region.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import StatusSection from '@/components/admin/queue-page/StatusSection'
import { BulkSelectionProvider } from '@/components/admin/queue-page/BulkSelectionContext'
import type { ColumnDef, MobileFieldsConfig, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'

// --- next/navigation mock ---------------------------------------------
// StatusSection calls useRouter() + useSearchParams() + usePathname(). We
// mock all three so the tests run under jsdom. Row expansion uses
// history.replaceState (not router.replace) to avoid triggering a soft
// navigation + re-running every server fetch on every row click; we spy on
// history.replaceState instead.
const replaceMock = vi.fn()
const refreshMock = vi.fn()
const pushMock = vi.fn()
let mockSearchParams = new URLSearchParams('')

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    replace: replaceMock,
    refresh: refreshMock,
    push: pushMock,
  }),
  useSearchParams: () => mockSearchParams,
  usePathname: () => '/dashboard/admin/test',
}))

const historyReplaceSpy = vi.spyOn(window.history, 'replaceState')

// --- fixtures ---------------------------------------------------------
type Row = { id: string; name: string; status: string }

const rows: Row[] = [
  { id: 'r1', name: 'Alpha', status: 'pending' },
  { id: 'r2', name: 'Bravo', status: 'pending' },
  { id: 'r3', name: 'Charlie', status: 'pending' },
]

const columns: ColumnDef<Row>[] = [
  { id: 'name', label: 'Name', render: (r) => <span>{r.name}</span> },
  { id: 'status', label: 'Status', render: (r) => <span>{r.status}</span> },
]

const mobileFields: MobileFieldsConfig<Row> = {
  primary: (r) => <span>{r.name}</span>,
  secondary: (r) => <span>{r.status}</span>,
}

const taxonomy: StatusTaxonomyEntry = {
  id: 'pending',
  label: 'Pending',
  tone: 'pending',
}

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
        {...overrides}
      />
    </BulkSelectionProvider>,
  )
}

beforeEach(() => {
  replaceMock.mockClear()
  refreshMock.mockClear()
  pushMock.mockClear()
  historyReplaceSpy.mockClear()
  mockSearchParams = new URLSearchParams('')
  // Reset jsdom URL so window.location.search is empty between tests.
  window.history.replaceState(null, '', '/')
  historyReplaceSpy.mockClear()
  cleanup()
})

describe('StatusSection — expandedContent row expansion', () => {
  it('does NOT render expanded panel when expandedContent is undefined (backward compat)', () => {
    renderSection()
    expect(screen.queryByRole('region', { name: /row details/i })).not.toBeInTheDocument()
  })

  it('renders expanded panel for the row matched by ?row= URL param', () => {
    mockSearchParams = new URLSearchParams('row=r2')
    const expandedContent = vi.fn((row: Row) => <div>EXPANDED-{row.id}</div>)
    const { container } = renderSection({ expandedContent })

    const table = container.querySelector('table')!
    const panel = within(table).getByRole('region', { name: /row details/i })
    expect(panel).toBeInTheDocument()
    expect(within(table).getByText('EXPANDED-r2')).toBeInTheDocument()
    // Only the matched row got its panel rendered
    expect(within(table).queryByText('EXPANDED-r1')).not.toBeInTheDocument()
    expect(within(table).queryByText('EXPANDED-r3')).not.toBeInTheDocument()
  })

  it('clicking a row updates ?row= URL param via history.replaceState (no navigation)', () => {
    const expandedContent = vi.fn((row: Row) => <div>EXPANDED-{row.id}</div>)
    const { container } = renderSection({ expandedContent })

    // Click the desktop-table row containing "Bravo" (r2)
    const table = container.querySelector('table')!
    const bravoCell = within(table).getByText('Bravo')
    const tr = bravoCell.closest('tr')!
    fireEvent.click(tr)

    // history.replaceState is the perf-critical path: no soft navigation,
    // no server re-fetch on every row click.
    expect(historyReplaceSpy).toHaveBeenCalled()
    const lastUrl = historyReplaceSpy.mock.calls.at(-1)![2] as string
    expect(lastUrl).toContain('row=r2')
    // router.replace should NOT fire — that would trigger the slow path.
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it('clicking the already-expanded row collapses it (removes ?row=)', () => {
    mockSearchParams = new URLSearchParams('row=r2')
    // Seed jsdom URL so toggleExpanded reads it via window.location.search.
    window.history.replaceState(null, '', '/?row=r2')
    historyReplaceSpy.mockClear()

    const expandedContent = vi.fn((row: Row) => <div>EXPANDED-{row.id}</div>)
    const { container } = renderSection({ expandedContent })

    const table = container.querySelector('table')!
    const bravoCell = within(table).getByText('Bravo')
    const tr = bravoCell.closest('tr')!
    fireEvent.click(tr)

    expect(historyReplaceSpy).toHaveBeenCalled()
    const lastUrl = historyReplaceSpy.mock.calls.at(-1)![2] as string
    expect(lastUrl).not.toContain('row=r2')
    expect(lastUrl).not.toMatch(/[?&]row=/)
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it('expanded row has aria-expanded="true"; non-expanded row aria-expanded="false"; panel row has role="region"', () => {
    mockSearchParams = new URLSearchParams('row=r2')
    const expandedContent = vi.fn((row: Row) => <div>EXPANDED-{row.id}</div>)
    const { container } = renderSection({ expandedContent })

    const table = container.querySelector('table')!
    const r1Row = within(table).getByText('Alpha').closest('tr')!
    const r2Row = within(table).getByText('Bravo').closest('tr')!
    const r3Row = within(table).getByText('Charlie').closest('tr')!

    expect(r1Row.getAttribute('aria-expanded')).toBe('false')
    expect(r2Row.getAttribute('aria-expanded')).toBe('true')
    expect(r3Row.getAttribute('aria-expanded')).toBe('false')

    const panel = within(table).getByRole('region', { name: /row details/i })
    expect(panel).toBeInTheDocument()
  })
})

describe('StatusSection — expand state offered to column / card renderers (opt-in)', () => {
  // Catches: a page that never opted in suddenly receiving `expand` (the ~20 other queue pages), or the Details toggle
  // pointing at an id the shell never renders (table and card panels have different ids), or a toggle that does not expand.
  it('hands each renderer the row\'s expand state with the shell\'s own panel id, only when expandedContent is set', () => {
    const seen: Record<string, unknown[]> = { table: [], card: [] }
    const cols: ColumnDef<Row>[] = [
      { id: 'name', label: 'Name', render: (r, _i, ctx) => { if (r.id === 'r2') seen.table.push(ctx?.expand); return <button type="button" onClick={ctx?.expand?.toggle}>tbl-{r.id}</button> } },
    ]
    const fields: MobileFieldsConfig<Row> = {
      primary: (r, ctx) => { if (r.id === 'r2') seen.card.push(ctx?.expand); return <span>{r.name}</span> },
      secondary: () => null,
    }
    // not opted in: no expand anywhere
    renderSection({ columns: cols, mobileFields: fields })
    expect(seen.table.every((e) => e === undefined)).toBe(true)
    expect(seen.card.every((e) => e === undefined)).toBe(true)
    cleanup()
    seen.table.length = 0; seen.card.length = 0

    renderSection({ columns: cols, mobileFields: fields, expandedContent: (row: Row) => <div>EXPANDED-{row.id}</div> })
    expect(seen.table.at(-1)).toMatchObject({ open: false, controlsId: 'row-panel-r2' })
    expect(seen.card.at(-1)).toMatchObject({ open: false, controlsId: 'row-card-panel-r2' })
    fireEvent.click(screen.getByRole('button', { name: 'tbl-r2' }))
    expect(screen.getAllByText('EXPANDED-r2').length).toBeGreaterThan(0)
    expect(seen.table.at(-1)).toMatchObject({ open: true })
  })
})
