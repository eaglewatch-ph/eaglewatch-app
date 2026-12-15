import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Row } from '../GuardMovementSection'

const open = vi.fn()
const nav = vi.hoisted(() => ({ params: new URLSearchParams(), writeParams: vi.fn(), isPhone: false }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/guard-movement/new-guards',
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: nav.writeParams }) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open }) }))
vi.mock('@/lib/use-table-view', () => ({ useListView: () => ({ view: nav.isPhone ? 'cards' : 'table', setView: vi.fn(), isPhone: nav.isPhone }) }))
vi.mock('@/lib/use-card-columns', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/use-card-columns')>()), useCardColumns: () => [1, vi.fn()] }))
vi.mock('../tracker/useTrackerSort', () => ({ useTrackerSort: () => ({ sort: { key: 'guard', dir: 'asc' }, onSort: vi.fn() }) }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/ui/ViewToggle', () => ({ default: () => null }))
// The seam under test is whether NewGuardsTabContent hands the selected stage a movement-form handler and its rows.
vi.mock('../tracker/TrackerSection', () => ({
  default: (p: { title: string; sort?: unknown; rows: { guard_name: string }[]; onChipClick?: (g: unknown, t: string) => void }) => (
    <div data-testid={p.title} data-sorted={p.sort ? 'yes' : 'no'}>
      {p.rows.map((r) => <span key={r.guard_name}>{r.guard_name}</span>)}
      {p.onChipClick && (
        <button onClick={() => p.onChipClick?.({ id: 'g1', full_name: 'Guard One', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1' }, 'new_guard')}>
          File movement
        </button>
      )}
    </div>
  ),
}))

import NewGuardsTabContent from '../new-guards/NewGuardsTabContent'

const row = (name: string, extra: Partial<Row> = {}): Row => ({ guard_name: name, guard_id: `g-${name}`, id: `m-${name}`, ...extra } as Row)

function tab(canEdit: boolean, rows: { n?: Row[]; i?: Row[]; o?: Row[] } = {}) {
  return (
    <NewGuardsTabContent
      newGuardRows={rows.n ?? []} forInterviewRows={rows.i ?? []} forOjtRows={rows.o ?? []}
      detachments={[{ id: 'd1', name: 'Alpha' }]} canEdit={canEdit} today="2026-11-13"
    />
  )
}
const renderTab = (canEdit: boolean, rows: { n?: Row[]; i?: Row[]; o?: Row[] } = {}) => render(tab(canEdit, rows))

afterEach(() => { cleanup(); vi.clearAllMocks(); nav.params = new URLSearchParams(); nav.isPhone = false })

describe('new guards tab — movement access (Deployment edit)', () => {
  it('an editor can open the movement form from the selected stage', async () => {
    const user = userEvent.setup()
    renderTab(true)
    const buttons = screen.getAllByRole('button', { name: 'File movement' })
    expect(buttons).toHaveLength(1) // one table: the selected stage
    await user.click(buttons[0])
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'movement', prefillType: 'new_guard', audience: 'admin' })
  })

  it('a Deployment viewer is offered no movement form', () => {
    renderTab(false)
    expect(screen.queryByRole('button', { name: 'File movement' })).toBeNull()
  })
})

describe('new guards tab — phone cards', () => {
  it('a sort saved on the desktop does not order the phone cards (no control to change it there)', () => {
    // Catches: a stuck desktop sort silently ordering the phone list while the group hint says default order.
    renderTab(true, { n: [row('Ana')] })
    expect(screen.getByTestId('New Guard')).toHaveAttribute('data-sorted', 'yes')
    cleanup()
    nav.isPhone = true
    renderTab(true, { n: [row('Ana')] })
    expect(screen.getByTestId('New Guard')).toHaveAttribute('data-sorted', 'no')
  })

  it('a phone can pick its own sort (the cards have no headers); the desktop has no phone control', async () => {
    // Catches: phone users with no way to sort New Guards.
    renderTab(true, { n: [row('Ana')] })
    expect(screen.queryByRole('combobox', { name: 'Sort rows' })).toBeNull()
    cleanup()
    nav.isPhone = true
    renderTab(true, { n: [row('Ana')] })
    await userEvent.setup().selectOptions(screen.getByRole('combobox', { name: 'Sort rows' }), 'name:asc')
    expect(screen.getByTestId('New Guard')).toHaveAttribute('data-sorted', 'yes')
  })
})

describe('new guards tab — stage chips', () => {
  it('chips carry the three counts and pressing one shows only that stage (and writes ?stage= shallow)', async () => {
    // Catches: a stage's guards unreachable after the three sections fold into chips.
    const user = userEvent.setup()
    const rows = { n: [row('Ana'), row('Ben')], i: [row('Cy')] }
    const { rerender } = renderTab(true, rows)
    expect(screen.getByRole('button', { name: 'New Guard 2' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'For Interview 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'For OJT 0' })).toBeInTheDocument()
    expect(screen.getByText('Ana')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'For Interview 1' }))
    // the stage is the URL: the shallow write lands in useSearchParams
    nav.params = new URLSearchParams('stage=for-interview')
    rerender(tab(true, rows))
    expect(screen.getByText('Cy')).toBeInTheDocument()
    expect(screen.queryByText('Ana')).toBeNull()
    const mutate = nav.writeParams.mock.calls[0][0] as (p: URLSearchParams) => void
    const p = new URLSearchParams()
    mutate(p)
    expect(p.get('stage')).toBe('for-interview')
    expect(nav.writeParams.mock.calls[0][1]).toEqual({ shallow: true })
  })

  it('follows ?stage= when it changes or is dropped after mount', () => {
    // Catches: the tab bar's own New Guards link (no ?stage=) leaving the list on the old stage while the URL says another.
    nav.params = new URLSearchParams('stage=for-ojt')
    const rows = { n: [row('Ana')], o: [row('Dee')] }
    const { rerender } = renderTab(true, rows)
    expect(screen.getByText('Dee')).toBeInTheDocument()
    nav.params = new URLSearchParams()
    rerender(tab(true, rows))
    expect(screen.getByText('Ana')).toBeInTheDocument()
    expect(screen.queryByText('Dee')).toBeNull()
  })

  it('opens on the stage named in ?stage=', () => {
    nav.params = new URLSearchParams('stage=for-ojt')
    renderTab(true, { n: [row('Ana')], o: [row('Dee')] })
    expect(screen.getByRole('button', { name: 'For OJT 1' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('Dee')).toBeInTheDocument()
  })
})

// The REAL TrackerSection (the file mocks it for the tests above): an onboarding employee with no acknowledged report.
describe('new guards rows without an acknowledged report (real TrackerSection)', () => {
  const noReport = (extra: Partial<Row> = {}): Row => ({
    id: '', movement_type: 'new_guard', guard_id: 'g-nr', guard_name: 'Nora Newhire', guard_code: 'NG-1', guard_position: 'Guard',
    guard_photo_url: null, guard_contact_number: null, detachment_id: 'd1', detachment_name: 'Alpha', effective_date: '', expected_return: null,
    notes: null, reviewer_notes: null, review_status: 'acknowledged', created_at: '2026-11-01T00:00:00Z', supervisor_name: '—',
    out_since: '2026-11-04', ...extra,
  } as Row)

  async function renderReal(r: Row, view: 'table' | 'cards') {
    const { default: Real } = await vi.importActual<typeof import('../tracker/TrackerSection')>('../tracker/TrackerSection')
    render(
      <Real
        title="New Guard" storageKey="t" rows={[r]} sort={{ key: null, dir: 'asc' } as never} onSort={vi.fn()} expanded tone="green"
        tab="new-guards" view={view} canEdit today="2026-11-13"
      />,
    )
  }

  it.each(['table', 'cards'] as const)('%s: a filed-but-unreviewed report shows a link to it, not an Acknowledged pill', async (view) => {
    // Catches: a filed onboarding report that looks missing, or a no-report employee shown as acknowledged.
    await renderReal(noReport({ pending_report: { id: 'p1', review_status: 'pending', movement_type: 'new_guard' } }), view)
    const links = screen.getAllByRole('link', { name: 'Report waiting for review' })
    expect(links.some((l) => l.getAttribute('href') === '/dashboard/admin/deployment/guard-movement/p1')).toBe(true)
    expect(screen.queryByText('Acknowledged')).toBeNull()
  })

  it.each(['table', 'cards'] as const)('%s: no report anywhere reads "No record on file" with no record actions', async (view) => {
    await renderReal(noReport(), view)
    expect(screen.getAllByText('No record on file').length).toBeGreaterThan(0)
    expect(screen.queryByText('Acknowledged')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Report waiting for review' })).toBeNull()
    // The table has no Details for a row with no record (every column is already visible); cards always carry it.
    if (view === 'table') {
      expect(screen.queryByRole('button', { name: 'Details' })).toBeNull()
      expect(within(screen.getByRole('table')).queryByRole('link', { name: /Edit/ })).toBeNull()
    }
  })
})