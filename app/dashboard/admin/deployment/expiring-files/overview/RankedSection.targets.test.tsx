import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RankedSection, { type RankedTargets } from './RankedSection'
import type { RankedDetachmentRow } from './queries'

const csvSpy = vi.hoisted(() => ({
  last: null as null | { csv: { filename: string; columns: { label: string; field: string }[] } },
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (props: NonNullable<typeof csvSpy.last>) => { csvSpy.last = props; return null },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

const TARGETS_PATH = '/dashboard/admin/deployment/expiring-files/targets'
const ROWS: RankedDetachmentRow[] = [
  { detachmentId: 'd1', detachmentName: 'Alpha', expiredDocs: 30, guardsAffected: 9, worstDaysOverdue: 40, perType: { nbi_clearance: 20, lesc: 10 } },
  { detachmentId: 'd2', detachmentName: 'Bravo', expiredDocs: 12, guardsAffected: 4, worstDaysOverdue: 15, perType: { nbi_clearance: 12 } },
  { detachmentId: 'd3', detachmentName: 'Charlie', expiredDocs: 5, guardsAffected: 2, worstDaysOverdue: 9, perType: { nbi_clearance: 5 } },
  { detachmentId: null, detachmentName: 'Unassigned', expiredDocs: 3, guardsAffected: 1, worstDaysOverdue: 2, perType: { nbi_clearance: 3 } },
]
// Alpha 30 vs 10 -> +20; Bravo 12 vs 20 -> met; Charlie and Unassigned have none.
const TARGETS: RankedTargets = { d1: { value: 10, month: '2026-12' }, d2: { value: 20, month: '2026-12' } }

function renderIt(targets: RankedTargets = TARGETS, canEditTargets = false) {
  return render(
    <RankedSection rows={ROWS} selectedId={null} onSelect={() => {}} typeIdByKey={{}} targets={targets} canEditTargets={canEditTargets} />,
  )
}
const headerLabels = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((h) => h.textContent?.trim() ?? '')
const rowCells = (name: string) => within(within(screen.getByRole('table')).getByRole('row', { name: new RegExp(name) })).getAllByRole('cell')
const sortedHeader = () => within(screen.getByRole('table')).getAllByRole('columnheader')
  .find((h) => ['ascending', 'descending'].includes(h.getAttribute('aria-sort') ?? ''))?.textContent
/** The target links inside the phone cards (their Details are collapsed, so hidden: true): every link outside the desktop table that points at one detachment's row. */
const phoneTargetLinks = () => screen.getAllByRole('link', { hidden: true })
  .filter((a) => !a.closest('table'))
  .map((a) => a.getAttribute('href'))
  .filter((h): h is string => !!h && h.includes('#det-'))
  .sort()
const hrefs = (el: HTMLElement) => within(el).queryAllByRole('link').map((l) => l.getAttribute('href'))

beforeEach(() => { localStorage.clear(); csvSpy.last = null })

describe('vs target: one visibility condition (hasTargets && !narrowed)', () => {
  it('is hidden everywhere while no detachment has a target, but the Backlog targets button stays', () => {
    renderIt({})
    expect(headerLabels()).not.toContain('vs target')
    expect(screen.getByRole('link', { name: 'Backlog targets' })).toHaveAttribute('href', TARGETS_PATH)
    // Phone cards: no vs-target text; sort dropdown: no distance option.
    expect(screen.queryByText(/vs target/, { selector: 'dt' })).toBeNull()
    const sortSelect = screen.getByRole('combobox', { name: /sort/i })
    expect(within(sortSelect).queryAllByRole('option').some((o) => /vs target/.test(o.textContent ?? ''))).toBe(false)
    // CSV: no target columns.
    expect(csvSpy.last!.csv.columns.map((c) => c.label)).not.toContain('Target')
    expect(csvSpy.last!.csv.columns.map((c) => c.label)).not.toContain('To target')
  })

  it('treats a map of undefined entries as no targets', () => {
    renderIt({ d1: undefined })
    expect(headerLabels()).not.toContain('vs target')
  })

  it('shows the column, the sort option, the phone-card text and the CSV columns once one target exists', () => {
    renderIt()
    expect(headerLabels()).toContain('vs target')
    const sortSelect = screen.getByRole('combobox', { name: /sort/i })
    expect(within(sortSelect).getAllByRole('option').some((o) => /vs target/.test(o.textContent ?? ''))).toBe(true)
    expect(screen.getAllByText(/vs target/, { selector: 'dt' }).length).toBeGreaterThan(0)
    expect(csvSpy.last!.csv.columns.map((c) => c.label)).toEqual(expect.arrayContaining(['Target', 'Target month', 'To target']))
  })

  it('is hidden while the selection is narrowed, even with targets, in all four places', () => {
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    expect(headerLabels()).not.toContain('vs target')
    const sortSelect = screen.getByRole('combobox', { name: /sort/i })
    expect(within(sortSelect).queryAllByRole('option').some((o) => /vs target/.test(o.textContent ?? ''))).toBe(false)
    expect(screen.queryByRole('link', { name: /Change the target/ })).toBeNull()
    expect(csvSpy.last!.csv.columns.map((c) => c.label)).not.toContain('Target')
  })

  it('a remembered sort by vs target falls back to the default sort when there are no targets (and is honoured with them)', () => {
    localStorage.setItem('ef-ranked-sort', JSON.stringify({ key: 'distance', dir: 'desc' }))
    const { unmount } = renderIt({})
    // Default sort = guards with an expired document, high to low.
    expect(sortedHeader()).toMatch(/Gds w\/ Expired/)
    unmount()
    renderIt()
    expect(sortedHeader()).toMatch(/vs target/)
  })
})

describe('vs target cells link to the targets page', () => {
  it('a value links to that detachment\'s row (desktop), for a viewer too', () => {
    renderIt(TARGETS, false)
    const alpha = rowCells('Alpha').find((c) => c.textContent?.includes('+20'))!
    expect(hrefs(alpha)).toEqual([`${TARGETS_PATH}#det-d1`])
    const bravo = rowCells('Bravo').find((c) => c.textContent?.includes('met'))!
    expect(hrefs(bravo)).toEqual([`${TARGETS_PATH}#det-d2`])
  })

  it('a "—" cell is a plain dash for a viewer and a "Set" link for someone who can edit targets', () => {
    const { unmount } = renderIt(TARGETS, false)
    const charlie = rowCells('Charlie')
    expect(charlie.some((c) => c.textContent === '—')).toBe(true)
    expect(screen.queryByRole('link', { name: /Set a backlog target/ })).toBeNull()
    unmount()

    renderIt(TARGETS, true)
    const set = within(screen.getByRole('table')).getByRole('link', { name: 'Set a backlog target for Charlie' })
    expect(set).toHaveTextContent('Set')
    expect(set).toHaveAttribute('href', `${TARGETS_PATH}#det-d3`)
  })

  it('an unassigned (null detachment) row gets no link and no Set, even for an editor', () => {
    renderIt(TARGETS, true)
    const row = within(screen.getByRole('table')).getByRole('row', { name: /Unassigned/ })
    expect(within(row).queryAllByRole('link').filter((l) => (l.getAttribute('href') ?? '').includes(TARGETS_PATH))).toHaveLength(0)
    expect(within(row).getAllByRole('cell').some((c) => c.textContent === '—')).toBe(true)
  })

  it('the phone cards carry the same links: value, Set (editor only), nothing for a null detachment', () => {
    renderIt(TARGETS, true)
    expect(phoneTargetLinks()).toEqual([`${TARGETS_PATH}#det-d1`, `${TARGETS_PATH}#det-d2`, `${TARGETS_PATH}#det-d3`])
  })

  it('the phone cards offer no Set to a viewer', () => {
    renderIt(TARGETS, false)
    expect(phoneTargetLinks()).toEqual([`${TARGETS_PATH}#det-d1`, `${TARGETS_PATH}#det-d2`])
  })
})

describe('vs target header tooltip', () => {
  it('has a keyboard-focusable info button that explains the column', async () => {
    const user = userEvent.setup()
    renderIt()
    const info = screen.getByRole('button', { name: 'About the vs target column' })
    expect(info.tagName).toBe('BUTTON')
    expect(info).not.toHaveAttribute('tabindex', '-1')
    info.focus()
    expect(info).toHaveFocus()
    expect((await screen.findAllByText(/Expired documents now minus this detachment's backlog target\. Click a value to change the target; Set adds one\./)).length).toBeGreaterThan(0)
  })
})
