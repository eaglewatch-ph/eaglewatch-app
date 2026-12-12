// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/x',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/admin/queue-page/BulkSelectionContext', () => ({
  useBulkSelection: () => ({ bulkMode: false, selection: { mode: 'ids', ids: [] }, toggleRow: vi.fn(), togglePage: vi.fn() }),
}))

import StatusSection from '@/components/admin/queue-page/StatusSection'

const taxonomy = { id: 'pending', label: 'Pending', tone: 'yellow', emptyTitle: 'Nothing pending', emptyBody: 'All caught up.' } as never
const base: Record<string, unknown> = {
  taxonomy, rows: [], totalRows: 0, page: 1, perPage: 25, prevHref: null, nextHref: null, onPerPageChange: vi.fn(),
  columns: [], mobileFields: { primary: () => null } as never, getRowId: (r: { id: string }) => r.id, hasFilters: false,
}
afterEach(cleanup)

describe('StatusSection - perPageOptions', () => {
  // Catches the Accessibility Overdue tab's 15-row default being unpickable (15 absent from the footer select).
  it('a config perPageOptions list reaches the footer select, and alwaysShowPagination keeps it on a single page', () => {
    const props = { ...base, mobileFields: { primary: () => null, secondary: () => null }, columns: [{ id: 'x', label: 'X', render: () => null }], rows: [{ id: 'a' }], totalRows: 3, perPage: 15, perPageOptions: [10, 15, 25], alwaysShowPagination: true }
    render(<StatusSection {...(props as object as React.ComponentProps<typeof StatusSection>)} />)
    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['10', '15', '25'])
    expect(select.value).toBe('15')
  })
  it('without perPageOptions the footer keeps its default choices', () => {
    const props = { ...base, mobileFields: { primary: () => null, secondary: () => null }, columns: [{ id: 'x', label: 'X', render: () => null }], rows: [{ id: 'a' }], totalRows: 3, perPage: 5, alwaysShowPagination: true }
    render(<StatusSection {...(props as object as React.ComponentProps<typeof StatusSection>)} />)
    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['5', '10', '25', '50', '100'])
  })
})

describe('StatusSection - loadFailed', () => {
  it('shows "couldn\'t load" and a "—" count instead of the empty-state hero', () => {
    render(<StatusSection {...(base as object as React.ComponentProps<typeof StatusSection>)} loadFailed />)
    expect(screen.getByRole('alert').textContent).toBe("Couldn't load this section — reload the page.")
    expect(screen.queryByText(/Nothing pending/)).toBeNull()
    expect(screen.getByText('(—)')).toBeTruthy()
  })
  it('a genuinely empty section still shows its hero', () => {
    render(<StatusSection {...(base as object as React.ComponentProps<typeof StatusSection>)} />)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText(/Nothing pending/)).toBeTruthy()
    expect(screen.getByText('(0)')).toBeTruthy()
  })
})

describe('StatusSection - frozen columns in a section that starts folded', () => {
  // Catches: Acknowledged / Deployed / Borrowed (folded by default) opening with every frozen column stuck at left 0,
  // so the number, movement and guard columns pile up when the table scrolls sideways.
  it('measures the frozen-column offsets when the folded section is expanded', () => {
    const widths = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    const props = {
      ...base,
      taxonomy: { ...(taxonomy as object), defaultCollapsed: true },
      mobileFields: { primary: () => null, secondary: () => null },
      columns: [1, 2, 3].map((n) => ({ id: `c${n}`, label: `Col ${n}`, render: () => null })),
      rows: [{ id: 'a' }], totalRows: 1, freezeColumns: 3,
    }
    render(<StatusSection {...(props as object as React.ComponentProps<typeof StatusSection>)} />)
    expect(screen.queryAllByRole('columnheader')).toHaveLength(0)
    fireEvent.click(screen.getAllByRole('button', { name: /Pending/ }).find((b) => b.hasAttribute('aria-expanded'))!)
    const lefts = screen.getAllByRole('columnheader').slice(0, 3).map((th) => (th as HTMLElement).style.left)
    expect(lefts).toEqual(['0px', '100px', '200px'])
    widths.mockRestore()
    vi.unstubAllGlobals()
  })
})
