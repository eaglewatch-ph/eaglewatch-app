// @vitest-environment jsdom
// "Select all N matching" captures a QUERY. When the page's membership changes under it (a different filter, or
// select-all stops being offered) the captured selection no longer describes the page, so the shell CLEARS it —
// including the rows ticked before Select all (exitFilterMode would silently revive those). A re-sort, a page
// change or a refresh keeps the same membership and keeps select-all. Shared by Guard Movements, Detachments,
// Employees and SA Payroll.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'
import type { BulkSelection, SelectAllMatchingConfig } from '@/components/admin/queue-page/bulk-selection'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/dashboard/admin/test',
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))

type Row = { id: string; status: string; name: string }
const ROWS: Row[] = ['a', 'b', 'c', 'd'].map((id) => ({ id, status: 'pending', name: `Row ${id.toUpperCase()}` }))

const onBulk = vi.fn(async (_s: BulkSelection) => ({ ok: true as const }))

function config(selectAllMatching: SelectAllMatchingConfig | undefined): QueuePageConfig<Row> {
  return {
    title: 'Test',
    statusTaxonomy: [{ id: 'pending', label: 'Pending', tone: 'pending' }],
    allowedTransitions: { pending: [] },
    transitionsRequiringReason: new Set(),
    transitionsWithOptionalReason: new Set(),
    columns: [{ id: 'name', label: 'Name', render: (r) => <span>{r.name}</span> }],
    mobileFields: { primary: (r) => <span>{r.name}</span>, secondary: () => null },
    filterConfig: { searchPlaceholder: 'Search', pills: [] } as never,
    onTransition: async () => ({ ok: true }),
    bulkActions: { enabled: true, actions: [{ label: 'Do it', tone: 'primary', onBulk }], selectAllMatching },
  }
}

const sam = (over: Partial<SelectAllMatchingConfig> = {}): SelectAllMatchingConfig => ({
  totalMatching: 40, filter: { det: 'A' }, filterSummary: 'Detachment A', noun: 'thing', ...over,
})

function tree(cfg: QueuePageConfig<Row>, rows: Row[] = ROWS) {
  return (
    <QueuePageShell<Row>
      bulkMode
      config={cfg}
      sections={[{
        taxonomy: { id: 'pending', label: 'Pending', tone: 'pending' as const },
        rows, totalRows: rows.length, page: 1, perPage: 20, prevHref: null, nextHref: null,
      }]}
      getRowId={(r) => r.id}
      getRowKind={(r) => r.status}
      searchValue=""
      activePillId={null}
      detachmentId={null}
      onSearchCommit={() => {}}
      onPillCommit={() => {}}
      onDetachmentCommit={() => {}}
      onPerPageCommit={() => {}}
    />
  )
}

const row = (name: string) => screen.getAllByText(name)[0].closest('tr') as HTMLElement
const tick = (name: string) => fireEvent.click(within(row(name)).getByRole('checkbox'))
const ticked = (name: string) => (within(row(name)).getByRole('checkbox') as HTMLInputElement).checked
const selectAll = () => fireEvent.click(screen.getByRole('button', { name: /Select all 40 things matching/ }))

beforeEach(() => {
  cleanup()
  onBulk.mockClear()
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})
afterEach(cleanup)

describe('QueuePageShell — select-all vs a changing filter', () => {
  function enterSelectAll() {
    const view = render(tree(config(sam())))
    tick('Row A'); tick('Row B')
    expect(screen.getByText('2 selected')).toBeTruthy()
    selectAll()
    expect(screen.getByText(/All 40 things matching \(Detachment A\) selected\./)).toBeTruthy()
    return view
  }

  it('a different filter exits select-all AND drops the earlier ticks (no banner, no bar, no row ticked)', () => {
    const view = enterSelectAll()
    view.rerender(tree(config(sam({ filter: { det: 'B' }, filterSummary: 'Detachment B' }))))
    expect(screen.queryByText(/All \d+ things matching/)).toBeNull()
    expect(screen.queryByText(/\d+ selected/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Do it' })).toBeNull()
    for (const n of ['Row A', 'Row B', 'Row C', 'Row D']) expect(ticked(n)).toBe(false)
  })

  it('select-all stops being offered → selection is dropped too', () => {
    const view = enterSelectAll()
    view.rerender(tree(config(undefined)))
    expect(screen.queryByText(/All \d+ things matching/)).toBeNull()
    expect(screen.queryByText(/\d+ selected/)).toBeNull()
    for (const n of ['Row A', 'Row B']) expect(ticked(n)).toBe(false)
  })

  it('a different filter object with the SAME membershipKey keeps select-all (and runs the CAPTURED filter)', async () => {
    const view = render(tree(config(sam({ filter: { det: 'A', sort: 'name:asc' }, membershipKey: 'det=A' }))))
    tick('Row A')
    selectAll()
    view.rerender(tree(config(sam({ filter: { det: 'A', sort: 'name:desc' }, membershipKey: 'det=A' }))))
    expect(screen.getByText(/All 40 things matching/)).toBeTruthy()
    // filter mode runs through the commit-time confirm (40 > 25 → typed count)
    fireEvent.click(screen.getByRole('button', { name: 'Do it' }))
    const dlg = await screen.findByRole('dialog')
    fireEvent.change(within(dlg).getByPlaceholderText('Type 40 to confirm'), { target: { value: '40' } })
    fireEvent.click(within(dlg).getByRole('button', { name: 'Do it' }))
    await waitFor(() => expect(onBulk).toHaveBeenCalled())
    expect(onBulk).toHaveBeenCalledWith({ mode: 'filter', filter: { det: 'A', sort: 'name:asc' }, excludedIds: [] }, undefined)
  })

  it('a different membershipKey exits even when the filter object is identical', () => {
    const view = render(tree(config(sam({ membershipKey: 'k1' }))))
    tick('Row A')
    selectAll()
    view.rerender(tree(config(sam({ membershipKey: 'k2' }))))
    expect(screen.queryByText(/All \d+ things matching/)).toBeNull()
    expect(ticked('Row A')).toBe(false)
  })

  it('the same filter with different rows / totalMatching (page change, sort, refresh) keeps select-all', () => {
    const view = enterSelectAll()
    view.rerender(tree(config(sam({ totalMatching: 38 })), [...ROWS].reverse().slice(0, 3)))
    expect(screen.getByText(/All 40 things matching \(Detachment A\) selected\./)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Do it' })).toBeTruthy()
  })

  it('key order inside the filter does not count as a change', () => {
    const view = render(tree(config(sam({ filter: { a: '1', b: '2' } }))))
    tick('Row A')
    selectAll()
    view.rerender(tree(config(sam({ filter: { b: '2', a: '1' } }))))
    expect(screen.getByText(/All 40 things matching/)).toBeTruthy()
  })

  it('a GM-shaped filter whose only change is acknowledged_from exits select-all', () => {
    const gm = (acknowledged_from: string) => sam({
      filter: { type: 'all', det: null, q: '', acknowledged_from, acknowledged_to: '2026-10-09' },
    })
    const view = render(tree(config(gm('2026-10-09'))))
    tick('Row A')
    selectAll()
    view.rerender(tree(config(gm('2026-10-01'))))
    expect(screen.queryByText(/All \d+ things matching/)).toBeNull()
    expect(ticked('Row A')).toBe(false)
  })

  it('ids-mode ticks that never entered select-all are left alone when the filter changes', () => {
    const view = render(tree(config(sam())))
    tick('Row A')
    view.rerender(tree(config(sam({ filter: { det: 'B' } }))))
    expect(screen.getByText('1 selected')).toBeTruthy()
    expect(ticked('Row A')).toBe(true)
  })
})

describe('QueuePageShell — a filter change DURING a bulk run', () => {
  it('keeps the run\'s progress + result dialog (with its warnings) even though the selection clears', async () => {
    let finish!: (r: Awaited<ReturnType<typeof onBulk>> | { ok: true; applied: number; warnings: { id: string; reason: string }[] }) => void
    const slow = vi.fn(async (_s: BulkSelection, _r?: string, progress?: { (d: number, t: number): void; preparing: () => void }) => {
      progress?.(1, 3)
      return new Promise<never>((resolve) => { finish = resolve as never })
    })
    const cfg = (sa: SelectAllMatchingConfig) => {
      const c = config(sa)
      c.bulkActions = { enabled: true, selectAllMatching: sa, actions: [{ label: 'Do it', tone: 'primary', progressLabel: 'Doing', customConfirm: true, onBulk: slow as never }] }
      return c
    }
    const view = render(tree(cfg(sam({ membershipKey: 'det=A' }))))
    tick('Row A')
    selectAll()
    fireEvent.click(screen.getByRole('button', { name: 'Do it' }))
    await waitFor(() => expect(screen.getByText('Doing 1 / 3…')).toBeTruthy())

    // The admin edits the filter mid-run: the selection is dropped…
    view.rerender(tree(cfg(sam({ membershipKey: 'det=B', filter: { det: 'B' } }))))
    expect(ticked('Row A')).toBe(false)
    expect(screen.queryByText(/All \d+ things matching/)).toBeNull()
    // …but the run's progress stays on screen, with no actions or Clear to start/abort anything else.
    expect(screen.getByText('Doing 1 / 3…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Do it' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()

    // The run finishes with a warning: the result dialog is shown, not lost with the unmounted bar.
    finish({ ok: true, applied: 2, warnings: [{ id: 'x1', reason: 'Outcome unknown — open the movement to check' }] })
    const dlg = await screen.findByRole('dialog')
    expect(within(dlg).getByText(/Outcome unknown — open the movement to check/)).toBeTruthy()
    expect(within(dlg).getByText(/Needs review 1\./)).toBeTruthy()

    // Done acknowledges it: the bar goes away for good.
    fireEvent.click(within(dlg).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByText(/Doing/)).toBeNull()
    expect(screen.queryByText('Working…')).toBeNull()
  })
})

// An embedded shell (a tab under a page with its own h1) must not print a second page-level h1.
describe('QueuePageShell — title heading level', () => {
  it('titleAs "h2" renders the title as a level-2 heading and no h1; omitted renders the h1', () => {
    const view = render(tree({ ...config(undefined), titleAs: 'h2' }))
    expect(screen.getByRole('heading', { level: 2, name: 'Test' })).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
    view.rerender(tree(config(undefined)))
    expect(screen.getByRole('heading', { level: 1, name: 'Test' })).toBeTruthy()
  })
})
