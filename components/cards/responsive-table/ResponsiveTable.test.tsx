import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import ResponsiveTable from './ResponsiveTable'
import type { RTColumn } from './mapping'
import { EmptyState } from '@/components/ui/empty-state'

type Row = { id: string; name: string; n: number; note: string | null }
const rows: Row[] = [{ id: '1', name: 'Alpha', n: 5, note: null }]
const columns: RTColumn<Row>[] = [
  { id: 'name', label: 'Name', render: (r) => r.name, card: 'primary' },
  { id: 'n', label: 'Count', render: (r) => r.n, align: 'right' },
  // field present only when note is non-null
  { id: 'note', label: 'Note', render: (r) => r.note ?? '—', cardRender: (r) => r.note },
]

describe('ResponsiveTable', () => {
  it('controlled table view renders a <table> with headers, no MobileCard', () => {
    render(<ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} view="table" />)
    expect(screen.getByRole('table')).toBeTruthy()
    expect(screen.getByText('Name')).toBeTruthy()
    expect(screen.getByText('Alpha')).toBeTruthy()
  })

  it('controlled cards view renders cards, no <table>; omits null fields', () => {
    render(<ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} view="cards" />)
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByText('Alpha')).toBeTruthy()
    // note is null → the "Note" field is omitted from the card
    expect(screen.queryByText('Note')).toBeNull()
  })

  it('shows the empty state when there are no rows', () => {
    render(
      <ResponsiveTable columns={columns} rows={[]} rowKey={(r) => r.id} view="table" emptyState="Nothing here" />,
    )
    expect(screen.getByText('Nothing here')).toBeTruthy()
  })

  it('responsive mode (no view) renders BOTH a table and cards', () => {
    render(<ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} />)
    expect(screen.getByRole('table')).toBeTruthy()
    // 'Alpha' appears once in the table cell and once in the MobileCard primary
    expect(screen.getAllByText('Alpha')).toHaveLength(2)
  })

  it('cards view applies the desktop grid class when cardColumns is set', () => {
    const { container } = render(
      <ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} view="cards" cardColumns={3} />,
    )
    // single-column on phones (grid base) → md:grid-cols-3 on desktop
    expect(container.querySelector('.md\\:grid-cols-3')).toBeTruthy()
  })

  it('renders thTitle as a <th title> attribute', () => {
    const cols2: RTColumn<Row> = { id: 'name', label: 'Name', render: (r) => r.name, thTitle: 'Full name' }
    render(<ResponsiveTable columns={[cols2]} rows={rows} rowKey={(r) => r.id} view="table" />)
    const th = screen.getByText('Name').closest('th')
    expect(th?.getAttribute('title')).toBe('Full name')
  })
})

// A sort button inside a column label cannot say which order is active: aria-sort on the <th> does. Without it screen readers lose the current sort.
describe('ResponsiveTable thAriaSort', () => {
  it('renders aria-sort on that column\'s th only', () => {
    const cols: RTColumn<Row>[] = [
      { id: 'name', label: 'Name', render: (r) => r.name, card: 'primary', thAriaSort: 'descending' },
      { id: 'n', label: 'Count', render: (r) => r.n },
    ]
    render(<ResponsiveTable columns={cols} rows={rows} rowKey={(r) => r.id} view="table" />)
    expect(screen.getByText('Name').closest('th')?.getAttribute('aria-sort')).toBe('descending')
    expect(screen.getByText('Count').closest('th')?.hasAttribute('aria-sort')).toBe(false)
  })
})

describe('ResponsiveTable cardVariant="list"', () => {
  type R = { id: string; name: string; code: string; remarks: string | null; phone: string }
  const listRows: R[] = [{ id: '1', name: 'Guard A', code: 'G-1', remarks: null, phone: '09000000001' }]
  const listCols: RTColumn<R>[] = [
    { id: 'name', label: 'Name', render: (r) => r.name, card: 'name' },
    { id: 'code', label: 'Code', render: (r) => r.code, card: 'code' },
    { id: 'remarks', label: 'Remarks', render: (r) => r.remarks ?? '—', cardRender: (r) => r.remarks },
    { id: 'phone', label: 'Phone', render: (r) => r.phone },
  ]

  // Today's MobileCard omits a null field and its label; the list card must keep the label with an em dash.
  it('list cards put null values in Details as —', () => {
    render(<ResponsiveTable columns={listCols} rows={listRows} rowKey={(r) => r.id} view="cards" cardVariant="list" />)
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByText('Remarks').nextElementSibling?.textContent).toBe('—')
    expect(screen.getByText('09000000001')).toBeTruthy()
    expect(screen.getByText('Guard A')).toBeTruthy()
  })

  // Catches: an empty "More flags: —" row on every History card, and other tables losing their — for empty values.
  it('hideWhenEmpty drops an empty Details row; a column without it still shows —', () => {
    const cols: RTColumn<R>[] = listCols.map((c) => (c.id === 'phone' ? { ...c, render: () => null, hideWhenEmpty: true } : c))
    render(<ResponsiveTable columns={cols} rows={listRows} rowKey={(r) => r.id} view="cards" cardVariant="list" />)
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.queryByText('Phone')).toBeNull()
    expect(screen.getByText('Remarks').nextElementSibling?.textContent).toBe('—')
  })
})

// #3059: EmptyState brings its own py-12, so the wrapper's py-12 on top doubled the padding of every EWDS empty list. A string (or any
// other) empty state keeps the wrapper padding: only the EmptyState element drops it.
describe('ResponsiveTable empty-state padding', () => {
  const wrapperOf = (text: string) => screen.getAllByText(text)[0].closest('td, div.rounded-lg') as HTMLElement
  const empty = <EmptyState kind="nothing-yet" message="No guards yet." />

  it.each(['table', 'cards'] as const)('an EmptyState element in %s view adds no py-12 of its own', (view) => {
    render(<ResponsiveTable columns={columns} rows={[]} rowKey={(r) => r.id} view={view} emptyState={empty} />)
    const box = view === 'table' ? screen.getByText('No guards yet.').closest('td') : screen.getByText('No guards yet.').closest('div.rounded-lg')
    expect(box?.className).not.toContain('py-12')
    if (view === 'cards') expect(box?.className).toContain('border') // the list box keeps its border
  })

  it.each(['table', 'cards'] as const)('a string emptyState in %s view keeps py-12', (view) => {
    render(<ResponsiveTable columns={columns} rows={[]} rowKey={(r) => r.id} view={view} emptyState="Nothing here" />)
    expect(wrapperOf('Nothing here').className).toContain('py-12')
  })
})

// pinEnd keeps a row's action columns reachable when the table scrolls sideways. Catches: the header pinned but its body cells not (or the reverse),
// pinning leaking onto other columns, and two pinned columns sitting on the same right offset (the first would hide under the second).
describe('ResponsiveTable pinEnd', () => {
  const pinCols: RTColumn<Row>[] = [
    { id: 'name', label: 'Name', render: (r) => r.name, card: 'primary' },
    { id: 'file', label: 'File', render: () => 'view', pinEnd: '7rem' },
    { id: 'actions', label: 'Actions', render: () => 'menu', pinEnd: '6rem' },
  ]

  it('pins the header and body cells of a pinned column, side by side, and no other column', () => {
    render(<ResponsiveTable columns={pinCols} rows={rows} rowKey={(r) => r.id} view="table" />)
    const cell = (text: string) => screen.getByText(text).closest('th, td') as HTMLElement
    for (const text of ['File', 'view', 'Actions', 'menu']) expect(cell(text).className).toContain('sticky')
    for (const text of ['Name', 'Alpha']) expect(cell(text).className).not.toContain('sticky')
    // File sits as far from the edge as Actions is wide; Actions sits on the edge.
    expect(cell('File').style.right).toBe('6rem')
    expect(cell('view').style.right).toBe('6rem')
    expect(cell('Actions').style.right).toBe('0px')
    expect(cell('menu').style.right).toBe('0px')
  })
})

// Catches: Next leaving the reader at the bottom of the new page (window or table scroller), and the screen jumping when it should not.
describe('ResponsiveTable page', () => {
  it('goes back to the list start on a page change only, and moves the window only when the top is off screen', () => {
    let top = -300
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ top }) as DOMRect)
    const table = (page: number, data: Row[] = rows) => (
      <ResponsiveTable columns={columns} rows={data} rowKey={(r) => r.id} view="table" page={page} />
    )
    const { container, rerender } = render(table(1))
    const scroller = container.querySelector('.overflow-x-auto') as HTMLElement
    Object.defineProperty(scroller, 'scrollTop', { value: 200, writable: true })
    Object.defineProperty(scroller, 'scrollLeft', { value: 40, writable: true })

    rerender(table(1, [{ id: '2', name: 'Bravo', n: 1, note: null }]))
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scroller.scrollTop).toBe(200)

    rerender(table(2))
    expect(scroller.scrollTop).toBe(0)
    expect(scroller.scrollLeft).toBe(40)
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'start' })

    top = 120
    scroller.scrollTop = 200
    rerender(table(3))
    expect(scroller.scrollTop).toBe(0)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    rect.mockRestore()
    delete (Element.prototype as Partial<Element>).scrollIntoView
  })

  // The failure caught (#520): a page reset made by something other than this list's pager dragged the window up to the list.
  it('holdScreen: a page change still resets the list box but leaves the window where it is', () => {
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ top: -300 }) as DOMRect)
    try {
      const table = (page: number) => (
        <ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} view="table" page={page} holdScreen />
      )
      const { container, rerender } = render(table(2))
      const scroller = container.querySelector('.overflow-x-auto') as HTMLElement
      Object.defineProperty(scroller, 'scrollTop', { value: 200, writable: true })

      rerender(table(1))
      expect(scroller.scrollTop).toBe(0)
      expect(scrollIntoView).not.toHaveBeenCalled()
    } finally {
      rect.mockRestore()
      delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })
})
