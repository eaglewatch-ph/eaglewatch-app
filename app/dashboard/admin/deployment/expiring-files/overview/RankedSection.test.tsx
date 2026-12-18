import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import RankedSection from './RankedSection'
import type { RankedDetachmentRow } from './queries'

const csvSpy = vi.hoisted(() => ({
  last: null as null | {
    csv: { filename: string; columns: { label: string; field: string }[]; rows: Record<string, unknown>[] }
  },
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (props: NonNullable<typeof csvSpy.last>) => {
    csvSpy.last = props
    return null
  },
}))

const safeRefresh = vi.hoisted(() => vi.fn(async () => 'refreshed'))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

// Every type present somewhere so all eight columns render.
const ROWS: RankedDetachmentRow[] = [
  {
    detachmentId: 'd1', detachmentName: 'Alpha', expiredDocs: 30, guardsAffected: 9, worstDaysOverdue: 40,
    perType: {
      lesc: 1, nbi_clearance: 2, police_clearance: 3, barangay_clearance: 4,
      medical_cert: 5, chest_xray: 6, neuro_psych: 7, drug_test: 2,
    },
  },
  {
    detachmentId: 'd2', detachmentName: 'Bravo', expiredDocs: 12, guardsAffected: 4, worstDaysOverdue: 15,
    perType: { nbi_clearance: 1, police_clearance: 1, barangay_clearance: 1, drug_test: 9 },
  },
]

const ORDER_LABELS = ['LESC', 'NBI', 'Police', 'Barangay', 'APE', 'Chest PA', 'Neuro-Psych', 'Drug Test']

function renderIt(targets = {}) {
  return render(<RankedSection rows={ROWS} selectedId={null} onSelect={() => {}} typeIdByKey={{}} targets={targets} />)
}

/** Header texts of the desktop table, sort-button labels only. */
function headerLabels(): string[] {
  const table = screen.getByRole('table')
  return within(table).getAllByRole('columnheader').map((h) => h.textContent?.trim() ?? '')
}

describe('RankedSection document filter', () => {
  beforeEach(() => { localStorage.clear(); csvSpy.last = null })

  it('lists the type columns in the owner order (LESC → Drug Test)', () => {
    renderIt()
    const labels = headerLabels()
    const idx = ORDER_LABELS.map((l) => labels.indexOf(l))
    expect(idx.every((i) => i >= 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
  })

  it('renders the seven chips in order, All docs pressed', () => {
    renderIt()
    const group = screen.getByRole('group', { name: 'Filter detachments by document' })
    const chips = within(group).getAllByRole('button')
    expect(chips.map((c) => c.textContent)).toEqual([
      'All docs', 'License (LESC)', 'Training cert', 'NBI, Police, Barangay', 'Clinic docs', 'Neuro', 'Drug test',
    ])
    expect(chips[0]).toHaveAttribute('aria-pressed', 'true')
  })

  it('narrows to NBI/Police/Barangay and the Expired total is their sum', () => {
    renderIt({ d1: { value: 10, month: '2026-12' } })
    expect(headerLabels()).toContain('vs target')
    fireEvent.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    const labels = headerLabels()
    for (const l of ['NBI', 'Police', 'Barangay']) expect(labels).toContain(l)
    for (const l of ['LESC', 'APE', 'Chest PA', 'Neuro-Psych', 'Drug Test']) expect(labels).not.toContain(l)
    // vs target is hidden under a narrowed view, with a note.
    expect(labels).not.toContain('vs target')
    expect(screen.getAllByText(/vs-target column is hidden/).length).toBeGreaterThan(0)
    // Alpha holds 2 NBI + 3 Police + 4 Barangay. The guard columns are dashes here (3 of the documents they hold can't be recounted), so the
    // document total is no longer a column: the per-type cells carry the counts and the Totals row's guard cell is a dash too.
    const alpha = screen.getByRole('row', { name: /Alpha/ })
    expect(within(alpha).getAllByRole('cell').map((c) => c.textContent)).toEqual(expect.arrayContaining(['2', '3', '4']))
    const foot = within(screen.getByRole('table')).getAllByRole('row').at(-1)!
    expect(foot).toHaveTextContent(/Totals/)
    expect(within(foot).getAllByRole('cell')[0]).toHaveTextContent('—')
  })

  it('hides detachments with nothing in the view, says how many, and numbers what is shown', () => {
    renderIt()
    // Neuro: only Alpha has any (7); Bravo has none.
    fireEvent.click(screen.getByRole('button', { name: 'Neuro' }))
    expect(screen.getByText('1 detachment with no expired Neuro hidden')).toBeInTheDocument()
    expect(screen.queryByText('Bravo')).not.toBeInTheDocument()
    expect(screen.getAllByText('Alpha').length).toBeGreaterThan(0)
    // Footer sums only shown rows.
    const foot = within(screen.getByRole('table')).getAllByRole('row').at(-1)!
    expect(within(foot).getAllByRole('cell')[0]).toHaveTextContent('7')
    expect(foot).toHaveTextContent('1 detachment')
    // Phone cards: no Bravo card either.
    expect(screen.queryAllByText('Bravo')).toHaveLength(0)
    // All docs shows both again, with no note.
    fireEvent.click(screen.getByRole('button', { name: 'All docs' }))
    expect(screen.queryByText(/hidden$/)).not.toBeInTheDocument()
    expect(screen.getAllByText('Bravo').length).toBeGreaterThan(0)
  })

  it('CSV: all docs carries every column and no filename suffix (target columns once a target exists)', () => {
    renderIt({ d1: { value: 10, month: '2026-12' } })
    const { csv } = csvSpy.last!
    expect(csv.filename).toBe('expired-by-detachment')
    const labels = csv.columns.map((c) => c.label)
    expect(labels).toEqual([
      'Rank', 'Detachment', 'Guards with expired', 'Guards expiring within 30 days', 'Expired docs', 'Worst days overdue',
      'Target', 'Target month', 'To target', ...ORDER_LABELS,
    ])
    expect(csv.rows).toHaveLength(2)
  })

  it('CSV follows the chip: view columns in owner order, view sum, no target, suffix, zero rows dropped', () => {
    renderIt({ d1: { value: 10, month: '2026-12' } })
    fireEvent.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    let { csv } = csvSpy.last!
    expect(csv.filename).toBe('expired-by-detachment-clearances')
    expect(csv.columns.map((c) => c.label)).toEqual([
      'Rank', 'Detachment', 'Guards with expired (selected documents)', 'Guards expiring within 30 days (selected documents)', 'Expired docs',
      'Worst days overdue (selected documents)', 'NBI', 'Police', 'Barangay',
    ])
    // Guards can't be recounted for 3 of the 8 documents from per-document counts: blank, never a stale all-documents figure.
    expect(csv.rows.map((r) => [r.detachment, r.expired_docs, r.guards_expired])).toEqual([
      ['Alpha', 9, ''], ['Bravo', 3, ''],
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Neuro' }))
    ;({ csv } = csvSpy.last!)
    expect(csv.filename).toBe('expired-by-detachment-neuro')
    expect(csv.columns.map((c) => c.label)).toEqual([
      'Rank', 'Detachment', 'Guards with expired (selected documents)', 'Guards expiring within 30 days (selected documents)', 'Expired docs',
      'Worst days overdue (selected documents)', 'Neuro-Psych',
    ])
    expect(csv.rows.map((r) => [r.rank, r.detachment, r.expired_docs])).toEqual([[1, 'Alpha', 7]])
  })

  it('a stored sort on a hidden column falls back to the default sort', () => {
    localStorage.setItem('ef-ranked-type-view', 'neuro')
    localStorage.setItem('ef-ranked-sort', JSON.stringify({ key: 'type:lesc', dir: 'asc' }))
    renderIt()
    const expiredHeader = screen.getByRole('columnheader', { name: /Gds w\/ Expired/ })
    expect(expiredHeader).toHaveAttribute('aria-sort', 'descending')
  })

  it('treats the legacy stored value "med" as All docs', () => {
    localStorage.setItem('ef-ranked-type-view', 'med')
    renderIt()
    expect(screen.getByRole('button', { name: 'All docs' })).toHaveAttribute('aria-pressed', 'true')
    expect(headerLabels()).toContain('LESC')
  })

  it('restores a stored chip and persists a new choice', () => {
    localStorage.setItem('ef-ranked-type-view', 'drug')
    renderIt()
    expect(screen.getByRole('button', { name: 'Drug test' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Clinic docs' }))
    expect(localStorage.getItem('ef-ranked-type-view')).toBe('clinic')
  })
})

// The RPC now also returns a site with documents due soon but nothing expired. Dropping it under a selection would hide guards the table
// counts as expiring; keeping a site with neither would be noise; and "0d" worst overdue would read as a measured figure.
describe('RankedSection expiring-only sites (nothing expired, guards due within 30 days)', () => {
  beforeEach(() => { localStorage.clear(); csvSpy.last = null })
  const SITES: RankedDetachmentRow[] = [
    {
      detachmentId: 'a', detachmentName: 'Alpha', expiredDocs: 2, guardsAffected: 2, worstDaysOverdue: 50,
      perType: { nbi_clearance: 2 }, perTypeWorst: { nbi_clearance: 50 }, guardSets: { nbi_clearance: 2 }, expiringGuardSets: {},
    },
    {
      detachmentId: 'q', detachmentName: 'Quiet', expiredDocs: 0, guardsAffected: 0, worstDaysOverdue: 0,
      perType: {}, perTypeWorst: {}, guardSets: {}, expiringGuardSets: { nbi_clearance: 2 },
    },
    {
      detachmentId: 'i', detachmentName: 'Idle', expiredDocs: 0, guardsAffected: 0, worstDaysOverdue: 0,
      perType: {}, perTypeWorst: {}, guardSets: {}, expiringGuardSets: { drug_test: 1 },
    },
  ]
  const csvOf = (name: string) => csvSpy.last!.csv.rows.find((r) => r.detachment === name)!

  it('lists every site unfiltered, with no "0d" worst overdue for the expiring-only ones', () => {
    render(<RankedSection rows={SITES} selectedId={null} onSelect={() => {}} typeIdByKey={{}} targets={{}} />)
    expect(screen.getAllByText('Quiet').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Idle').length).toBeGreaterThan(0)
    expect(csvOf('Quiet')).toMatchObject({ guards_expired: 0, guards_expiring: 2, expired_docs: 0, worst_days_overdue: '' })
    expect(csvOf('Alpha').worst_days_overdue).toBe(50)
    const quietRow = within(screen.getByRole('table')).getAllByRole('row').find((r) => within(r).queryByText('Quiet'))!
    expect(quietRow.textContent).not.toContain('0d')
  })

  it('keeps an expiring-only site when the selection has expiring guards there, drops it when it has neither', () => {
    render(<RankedSection rows={SITES} selectedId={null} onSelect={() => {}} typeIdByKey={{}} targets={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    expect(screen.getAllByText('Quiet').length).toBeGreaterThan(0)
    expect(screen.queryAllByText('Idle')).toHaveLength(0)
    expect(screen.getByText('1 detachment with no expired NBI, Police, Barangay hidden')).toBeInTheDocument()
    expect(csvOf('Quiet')).toMatchObject({ guards_expiring: 2, expired_docs: 0, worst_days_overdue: '' })
  })

  it('the Totals worst overdue stays the max of the sites that have one: an expiring-only site does not turn it into a dash', () => {
    render(<RankedSection rows={SITES} selectedId={null} onSelect={() => {}} typeIdByKey={{}} targets={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    const foot = within(screen.getByRole('table')).getAllByRole('row').at(-1)!
    expect(foot).toHaveTextContent('50d')
  })

  it('offers no "Set" target link for a site with nothing expired (the targets page has no row for it)', () => {
    // Alpha has a target so the vs-target column shows; Idle/Quiet have none and nothing expired.
    render(<RankedSection rows={SITES} selectedId={null} onSelect={() => {}} typeIdByKey={{}} targets={{ a: { value: 1, month: '2026-12' } }} canEditTargets />)
    expect(screen.queryByRole('link', { name: 'Set a backlog target for Quiet' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Set a backlog target for Idle' })).toBeNull()
  })
})

describe('RankedSection when the ranking could not be read', () => {
  it('offers Retry, and pressing it re-reads the page (a failed read must not be a dead end)', () => {
    safeRefresh.mockClear()
    render(<RankedSection rows={[]} unavailable selectedId={null} onSelect={() => {}} typeIdByKey={{}} />)
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn.t load the expired documents by detachment/)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })
})

describe('RankedSection hard-copy checklist link', () => {
  it('links the all-sites "Hard copies to bring" checklist (no ?det=)', () => {
    renderIt()
    const link = screen.getByText('Hard copies to bring (all sites)')
    expect(link.getAttribute('href')).toBe('/dashboard/admin/deployment/expiring-files/bring-originals/pdf')
  })
})

describe('RankedSection sticky columns', () => {
  it('keeps the Detachment minimum width on an inner block and the sticky offsets equal to the real column widths', () => {
    renderIt()
    const table = screen.getByRole('table')
    const heads = within(table).getAllByRole('columnheader')
    const detachment = heads.find((h) => h.textContent?.trim() === 'Detachment') as HTMLElement
    // jsdom cannot measure layout: this pins the class contract (min-width is ignored on a table cell, so it must not live on the <th>).
    expect(detachment.className).not.toMatch(/min-w-/)
    expect(detachment.firstElementChild?.className).toContain('min-w-[11rem]')
    // 44px tick column -> "#" pinned at 44px (left-11) and 40px wide -> Detachment pinned at 84px.
    const tick = heads[0]
    const rank = heads.find((h) => h.textContent?.trim() === '#') as HTMLElement
    expect(tick.className).toContain('w-11')
    expect(rank.className).toContain('left-11')
    expect(rank.className).toContain('w-10')
    expect(detachment.className).toContain('left-[84px]')
  })
})
