import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import NonConformingTagsTable, { type TagRow } from '../NonConformingTagsTable'

// The "Days open" / overdue styling comes from the server-computed `nowMs`
// prop, never Date.now() read during render — otherwise the server HTML and
// the device clock can disagree and fail hydration (#418).
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}))

// jsdom has no matchMedia implementation — useTableView's viewport check
// reads it on mount.
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: vi.fn(),
  removeListener: vi.fn(),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  dispatchEvent: vi.fn(),
})) as unknown as typeof window.matchMedia

const ROWS: TagRow[] = [
  {
    id: 'tag-1',
    employee_id: 'emp-1',
    label_text: 'Uniform violation',
    tag_date: '2026-05-01',
    target_date: '2026-05-03',
    resolved_at: null,
    tagged_by_name: 'Admin',
    blocks_assignment_orders: false,
  },
]

describe('NonConformingTagsTable', () => {
  afterEach(() => vi.useRealTimers())

  it('renders the same overdue/days-lapsed text whatever the device clock says', () => {
    const nowMs = Date.parse('2026-05-04T10:00:00Z')

    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-05-04T10:00:00Z'))
    const a = render(<NonConformingTagsTable rows={ROWS} variant="embedded" nowMs={nowMs} />)
    const aText = a.container.textContent

    vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
    const b = render(<NonConformingTagsTable rows={ROWS} variant="embedded" nowMs={nowMs} />)
    const bText = b.container.textContent

    expect(bText).toBe(aText)
    expect(aText).toContain('Overdue · 1d')
  })

  it('a tag created 20 days ago, due 2 days ago reads Overdue · 2d, not 20d', () => {
    // The chip used to count from the tag date, so a barely-late tag looked weeks overdue; the Days open column keeps counting from the tag date.
    const row: TagRow = { ...ROWS[0], tag_date: '2026-04-14', target_date: '2026-05-02' }
    const { container } = render(<NonConformingTagsTable rows={[row]} variant="embedded" nowMs={Date.parse('2026-05-04T10:00:00Z')} />)
    expect(container.textContent).toContain('Overdue · 2d')
    expect(container.textContent).not.toContain('Overdue · 20d')
  })

  it('reflects a different `nowMs` as a different days-lapsed count', () => {
    const early = render(<NonConformingTagsTable rows={ROWS} variant="embedded" nowMs={Date.parse('2026-05-04T10:00:00Z')} />)
    expect(early.container.textContent).toContain('Overdue · 1d')

    const later = render(<NonConformingTagsTable rows={ROWS} variant="embedded" nowMs={Date.parse('2026-05-11T10:00:00Z')} />)
    expect(later.container.textContent).toContain('Overdue · 8d')
    expect(screen.queryAllByText(/Overdue/).length).toBeGreaterThan(0)
  })

  it("re-sorts the priority order when nowMs advances on the same mounted table", () => {
    // Alpha: tagged earlier but not due until 10 May. Bravo: tagged later, due 3 May.
    // 4 May: only Bravo is overdue, so it ranks first. 11 May: both overdue, so the
    // longer-lapsed Alpha ranks first. The memoised order must follow `nowMs`.
    const rows: TagRow[] = [
      { ...ROWS[0], id: "alpha", label_text: "Alpha tag", tag_date: "2026-05-01", target_date: "2026-05-10" },
      { ...ROWS[0], id: "bravo", label_text: "Bravo tag", tag_date: "2026-05-02", target_date: "2026-05-03" },
    ]
    const order = (text: string | null) => {
      const t = text ?? ""
      return t.indexOf("Alpha tag") < t.indexOf("Bravo tag") ? "alpha-first" : "bravo-first"
    }
    const view = render(<NonConformingTagsTable rows={rows} variant="embedded" nowMs={Date.parse("2026-05-04T10:00:00Z")} />)
    expect(order(view.container.textContent)).toBe("bravo-first")

    view.rerender(<NonConformingTagsTable rows={rows} variant="embedded" nowMs={Date.parse("2026-05-11T10:00:00Z")} />)
    expect(order(view.container.textContent)).toBe("alpha-first")
  })
})

// The list shows tags to HR who act on them: these three catch a wrong or misleading read of one row / one empty list.
describe('NonConformingTagsTable list rows and empty states', () => {
  const NOW = Date.parse('2026-05-11T10:00:00Z')
  const page = (rows: TagRow[], extra: Record<string, unknown> = {}) =>
    render(<NonConformingTagsTable rows={rows} showGuardColumn canEdit nowMs={NOW} {...extra} />)

  it('a resolved tag keeps its number in Days open (counted to the day it was resolved) with the Resolved chip beside it', () => {
    // It used to print the word "Resolved" in the number column, so HR lost how long the tag had been open.
    const resolved: TagRow = { ...ROWS[0], tag_date: '2026-05-01', resolved_at: '2026-05-04T02:00:00Z', employee_name: 'Ana Reyes' }
    const { container } = page([resolved])
    const cells = Array.from(within(container.querySelector('table')!).getAllByRole('row')[1].querySelectorAll('td')).map((c) => c.textContent)
    expect(cells).toContain('3Resolved')
  })

  it('the Resolved date is the Manila day, the same day Days open counts to', () => {
    // Resolved 01:00 on 2 May in Manila (17:00Z on 1 May): the UTC slice printed May 1 beside a Days open number counted to May 2.
    const resolved: TagRow = { ...ROWS[0], tag_date: '2026-05-01', resolved_at: '2026-05-01T17:00:00Z', employee_name: 'Ana Reyes' }
    const { container } = page([resolved])
    const cells = Array.from(within(container.querySelector('table')!).getAllByRole('row')[1].querySelectorAll('td')).map((c) => c.textContent)
    expect(cells).toContain('May 2, 2026')
    expect(cells).toContain('1Resolved')
  })

  it('an empty list with no filter says nothing is there yet and points to the guard profile, with no Clear filters', () => {
    page([], { emptyMessage: "No open tags. To add a tag, open the guard's profile." })
    expect(screen.getAllByText(/To add a tag, open the guard's profile\./).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
  })

  it('an empty list under a filter reads "no match" with Clear filters, not "no tags yet"', () => {
    // Otherwise a filtered-out list tells HR nobody has been tagged.
    page([], { emptyMessage: 'No open tags.', clearFiltersHref: '/dashboard/admin/non-conforming-tags' })
    expect(screen.getAllByText('No tags match these filters.').length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: 'Clear filters' }).length).toBeGreaterThan(0)
    expect(screen.queryByText(/No open tags/)).toBeNull()
  })

  it('deny: a viewer who cannot edit gets View and no Resolve, no Action menu and no tick boxes; an editor gets all three', () => {
    const row: TagRow = { ...ROWS[0], employee_name: 'Ana Reyes' }
    const view = page([row], { canEdit: false, showBulkActions: true })
    expect(screen.getAllByRole('link', { name: /^View / }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /^Resolve / })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Action ···/ })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    view.unmount()
    page([row], { canEdit: true, showBulkActions: true })
    expect(screen.getAllByRole('button', { name: /^Resolve / }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: /^Action ···/ }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(0)
  })
})
