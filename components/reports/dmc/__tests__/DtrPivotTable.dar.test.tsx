import type { ComponentProps } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const push = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push, replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/dmc',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/dmc-add-guard', () => ({ removeAddedGuard: vi.fn() }))
vi.mock('@/components/reports/AddGuardToDmcModal', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({
  default: ({ target }: { target: { entryId: string; darOwned?: boolean; darHref?: string | null } }) => (
    <div data-testid="soundoff-card" data-entry={target.entryId} data-owned={String(!!target.darOwned)} data-href={target.darHref ?? ''} />
  ),
}))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({
  default: ({ target, ownRecord }: { target: { mode: string }; ownRecord?: boolean }) => (
    <div data-testid="edit-modal" data-mode={target.mode} data-own={String(!!ownRecord)} />
  ),
}))
vi.mock('@/components/reports/dmc/DarConflictPanel', () => ({
  default: ({ target }: { target: { view: { guardId: string; blocked: string | null }; canResolve: boolean; ownRecord?: boolean; darHref: string | null } }) => (
    <div data-testid="conflict-panel" data-resolve={String(target.canResolve)} data-own={String(!!target.ownRecord)} data-href={target.darHref ?? ''}>
      {target.view.guardId}{target.view.blocked ? ` ${target.view.blocked}` : ''}
    </div>
  ),
}))

import DtrPivotTable from '../DtrPivotTable'
import { dtrCellMatchesStatusFilter } from '@/lib/dtr/status-filter'
import { buildDarBlock, type SoundoffSession } from '@/lib/dmc/dar-source'

const D1 = '2026-06-01'
const D2 = '2026-06-02'
const DAR_BASE = '/dashboard/supervisors-portal/daily-reports/2026-06-02/dar'

const view = (guardId: string, blocked: null | 'multiple_dar_entries') => ({
  guardId, workDate: D2, detachmentId: 'det-1', darEntryId: blocked ? null : 'e-1',
  dar: { status: 'present', timeIn: null, timeOut: null, hours: 8 },
  soundoff: {}, fields: ['hours'], open: true, blocked, token: {}, history: [], cellEdited: false,
})

const cell = (over: Record<string, unknown> = {}) => ({
  entryId: 'e', hours: 8, isExtension: false, status: 'present', shift: 'DS', confirmed: false, edited: false,
  editReasonCode: null, editReasonDetail: null, editedByName: null, editedAt: null, confirmedByName: null, confirmedAt: null,
  flagType: null, soundoffIds: { start: null, end: null, dayOff: null }, source: 'other', darConflict: null, ...over,
})

const dar = (over: Record<string, unknown> = {}) => ({
  ownsFrom: D2, ownedDates: { [D2]: true }, canAmendDates: { [D2]: true }, openDate: D2,
  missing: [{ guardId: 'g-9', guardName: 'Off Grid', dates: [{ date: D2, draft: true }] }],
  suggestions: { 'g-1': { [D2]: { label: '≈8.0', title: 't', complete: true } } },
  duplicates: [{ guardId: 'g-8', guardName: 'Twin Claim', date: D2 }],
  ...over,
})

const makeProps = (darOver: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  detachmentBlocks: [
    {
      detachmentId: 'det-1', detachmentName: 'Branch A',
      guards: [
        { guardId: 'g-1', guardName: 'Maria Santos', days: { [D1]: cell({ entryId: 'e-1', source: 'soundoff' }) }, totalHours: 8 },
        { guardId: 'g-2', guardName: 'Pedro Cruz', days: { [D2]: cell({ entryId: 'e-2', source: 'dar', darConflict: view('g-2', null) }) }, totalHours: 8 },
        { guardId: 'g-4', guardName: 'Dar Only', days: { [D2]: cell({ entryId: 'e-4', source: 'dar' }) }, totalHours: 8 },
        { guardId: 'g-3', guardName: 'Ana Reyes', days: { [D2]: cell({ entryId: 'e-3', source: 'dar', darConflict: view('g-3', 'multiple_dar_entries') }) }, totalHours: 8 },
      ],
      totalHours: 24, authByDate: {}, primarySa: null, clientGuardPool: [{ id: 'p' }], dar: dar(darOver),
    },
    {
      detachmentId: 'det-2', detachmentName: 'Branch B',
      guards: [{ guardId: 'g-5', guardName: 'No Dar', days: {}, totalHours: 0 }],
      totalHours: 0, authByDate: {}, primarySa: null, clientGuardPool: [{ id: 'p' }],
    },
  ],
  dates: [D1, D2],
  periodStart: D1, periodEnd: '2026-06-15', payrollPeriods: [],
  stats: { totalGuards: 4, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 0, needsAttentionCount: 2, editedCount: 0 },
  confirmedDetachmentIds: [], saOptions: [], currentSaFilter: null, isAdmin: true,
  currentStatusFilter: '', currentSearch: '', revalidatePath: '/dashboard/reports/dmc',
  viewer: { userId: 'u1', isAdmin: true, saDetachmentIds: [] },
  soundoffSurface: 'reports-sa' as const,
  rosterEditableDetachmentIds: ['det-1', 'det-2'],
  canResolveConflicts: true,
  ...extra,
})
const renderIt = (darOver: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  render(<DtrPivotTable {...(makeProps(darOver, extra) as unknown as ComponentProps<typeof DtrPivotTable>)} />)

// The <td> of one guard's date cell.
const tdFor = (guardName: string, col: number) => {
  // The attention queue repeats names; the grid's own name lives in a <td><span>.
  const row = screen.getByText(guardName, { selector: 'td span' }).closest('tr')!
  return row.querySelectorAll('td')[col] as HTMLElement
}

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DtrPivotTable at a DAR-owned site', () => {
  it('1. shows SO / ≠ badges (with sr-only "disagree") and the faded suggestion', () => {
    renderIt()
    expect(within(tdFor('Maria Santos', 1)).getByText('SO')).toBeInTheDocument()
    const conflictTd = tdFor('Pedro Cruz', 2)
    expect(within(conflictTd).getByText('≠')).toBeInTheDocument()
    expect(conflictTd.textContent).toMatch(/disagree/)
    expect(conflictTd.querySelector('.sr-only')).not.toBeNull()
    expect(conflictTd.className).toMatch(/ring-amber-400/)
    expect(within(tdFor('Maria Santos', 2)).getByText('≈8.0')).toBeInTheDocument()
  })

  it('2. a conflict cell opens the panel; so does a blocked (multiple_dar_entries) one', () => {
    renderIt()
    fireEvent.click(tdFor('Pedro Cruz', 2))
    expect(screen.getByTestId('conflict-panel')).toHaveTextContent('g-2')
    expect(screen.getByTestId('conflict-panel').dataset.resolve).toBe('true')
    cleanup(); renderIt()
    fireEvent.click(tdFor('Ana Reyes', 2))
    expect(screen.getByTestId('conflict-panel')).toHaveTextContent('g-3 multiple_dar_entries')
    // Blocked views are never resolvable from the grid.
    expect(screen.getByTestId('conflict-panel').dataset.resolve).toBe('false')
    expect(push).not.toHaveBeenCalled()
  })

  it('2b. an admin without manhour edit (canResolveConflicts false) still sees the conflict but cannot resolve it; the DAR link stays', () => {
    renderIt({}, { canResolveConflicts: false })
    fireEvent.click(tdFor('Pedro Cruz', 2))
    const panel = screen.getByTestId('conflict-panel')
    expect(panel).toHaveTextContent('g-2')
    expect(panel.dataset.resolve).toBe('false')
    expect(panel.dataset.href).toBe(`${DAR_BASE}?det=det-1&guard=g-2`)
  })

  it('3. the suggestion cell routes to the DAR for that guard and date', () => {
    renderIt()
    fireEvent.click(tdFor('Maria Santos', 2))
    expect(push).toHaveBeenCalledWith(`${DAR_BASE}?det=det-1&guard=g-1`)
  })

  it('3b. an owned cell WITH an entry (no sound-offs, no conflict) opens the card so Confirm works — no push', () => {
    renderIt()
    fireEvent.click(tdFor('Dar Only', 2))
    const card = screen.getByTestId('soundoff-card')
    expect(card.dataset.entry).toBe('e-4')
    expect(card.dataset.owned).toBe('true')
    expect(card.dataset.href).toBe(`${DAR_BASE}?det=det-1&guard=g-4`)
    expect(push).not.toHaveBeenCalled()
    expect(screen.queryByTestId('edit-modal')).toBeNull()
  })

  it('3c. the same cell for a viewer who cannot amend still opens the card (confirm only, no DAR link)', () => {
    renderIt({ canAmendDates: {} })
    fireEvent.click(tdFor('Dar Only', 2))
    const card = screen.getByTestId('soundoff-card')
    expect(card.dataset.owned).toBe('true')
    expect(card.dataset.href).toBe('')
    expect(push).not.toHaveBeenCalled()
  })

  it('4. a pre-cutover date keeps the normal edit modal', () => {
    renderIt()
    fireEvent.click(tdFor('Maria Santos', 1))
    expect(screen.getByTestId('edit-modal')).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
  })

  it('5. + Add Guard shows on a DAR block while the period still has a non-owned date, and on a plain one', () => {
    renderIt() // D1 is pre-cutover (not owned) → the mid-period-switch site can still add a guard
    expect(screen.getAllByRole('button', { name: '+ Add Guard' })).toHaveLength(2)
  })

  it('5b. + Add Guard is hidden on a DAR block whose every date is owned', () => {
    renderIt({ ownedDates: { [D1]: true, [D2]: true } })
    expect(screen.getAllByRole('button', { name: '+ Add Guard' })).toHaveLength(1)
    // The single button belongs to Branch B (the block after the DAR one).
    const addRow = screen.getByRole('button', { name: '+ Add Guard' }).closest('tr')!
    expect(addRow.previousElementSibling?.textContent).toContain('No Dar')
  })

  it('6. lists guards who sounded off with no DAR entry, linked to the DAR', () => {
    renderIt()
    const box = screen.getByText(/1 guard sounded off with no DAR entry/).closest('[role="status"]') as HTMLElement
    const link = within(box).getByRole('link', { name: /Off Grid · Jun 2 \(draft not submitted\)/ })
    expect(link).toHaveAttribute('href', `${DAR_BASE}?det=det-1&guard=g-9`)
  })

  it('6a. a day-off sound-off with no DAR entry raises no "sounded off with no DAR entry" warning; a worked one still does', () => {
    const so = (over: Partial<SoundoffSession>): SoundoffSession => ({
      guardId: 'g-9', guardName: 'Off Grid', workDate: D2, detachmentId: 'det-1', startAt: null, endAt: null, hours: null,
      isDayOff: false, darClaims: 0, darEntryId: null, darDetachmentId: null, darDrafts: 0, ...over,
    })
    const built = (sessions: SoundoffSession[]) => buildDarBlock({
      detachmentId: 'det-1', ownsFrom: D2, ownedDates: new Set([D2]), amendableDates: new Set([D2]), dates: [D1, D2], today: D2,
      cells: new Map([['g-9', new Map()]]), sessions, resolutions: new Map(),
    }).block!
    const dayOff = built([so({ isDayOff: true })])
    renderIt({ missing: dayOff.missing })
    expect(screen.queryByText(/sounded off with no DAR entry/)).toBeNull()
    cleanup()
    const worked = built([so({ startAt: '2026-06-02T08:00:00+08:00', endAt: '2026-06-02T20:00:00+08:00', hours: 12 })])
    renderIt({ missing: worked.missing })
    expect(screen.getByText(/1 guard sounded off with no DAR entry/)).toBeInTheDocument()
  })

  it('6b. lists guards on more than one DAR entry, linked to the DAR', () => {
    renderIt()
    const box = screen.getByText(/1 guard is on more than one DAR entry/).closest('[role="status"]') as HTMLElement
    const link = within(box).getByRole('link', { name: 'Twin Claim · Jun 2' })
    expect(link).toHaveAttribute('href', `${DAR_BASE}?det=det-1&guard=g-8`)
  })

  it('7. the header carries a DAR chip and an Open DAR link', () => {
    renderIt()
    expect(screen.getByTitle(/Hours come from the DAR from June 2, 2026/)).toHaveTextContent('DAR')
    expect(screen.getByRole('link', { name: 'Open DAR' })).toHaveAttribute('href', `${DAR_BASE}?det=det-1`)
  })

  it('8. a viewer who cannot amend gets no links, no push, a toast, and a read-only panel', () => {
    renderIt({ canAmendDates: {}, openDate: null })
    fireEvent.click(tdFor('Maria Santos', 2))
    expect(push).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith('Hours at this site come from the DAR. Ask the site supervisor to change them.')
    expect(screen.getByText(/Off Grid · Jun 2 \(draft not submitted\)/).closest('a')).toBeNull()
    expect(screen.getByText(/Twin Claim · Jun 2/).closest('a')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open DAR' })).toBeNull()
    fireEvent.click(tdFor('Pedro Cruz', 2))
    expect(screen.getByTestId('conflict-panel').dataset.resolve).toBe('false')
    expect(screen.getByTestId('conflict-panel').dataset.href).toBe('')
  })

  it('9. the attention queue lists the DAR conflict and the Needs attention filter keeps it', () => {
    renderIt()
    expect(screen.getAllByText('DAR ≠ sound-off').length).toBeGreaterThanOrEqual(1)
    cleanup()
    renderIt({}, { currentStatusFilter: 'flagged' })
    expect(screen.getByText('Pedro Cruz', { selector: 'td span' })).toBeInTheDocument()
    expect(screen.queryByText('Maria Santos', { selector: 'td span' })).toBeNull()
  })

  // Failure caught: a flagged read-only home-store Day-Off listed in Needs Attention opens the editor on a cell the grid itself refuses to open.
  it('a flagged read-only Day-Off is not in the attention queue and opens nothing', () => {
    const p = makeProps({}, { rosterEditableDetachmentIds: ['det-9'] })
    p.detachmentBlocks = [{
      detachmentId: 'det-9', detachmentName: 'Plain Branch',
      guards: [{ guardId: 'g-7', guardName: 'Plain Guard', days: { [D2]: cell({ entryId: 'e-7', status: 'day_off', flagType: 'day_off_conflict', readOnly: true }) }, totalHours: 0 }],
      totalHours: 0, authByDate: {}, primarySa: null, clientGuardPool: [{ id: 'p' }],
    }] as never
    render(<DtrPivotTable {...(p as unknown as ComponentProps<typeof DtrPivotTable>)} />)
    expect(screen.queryByText(/need SA attention/)).toBeNull()
    fireEvent.click(tdFor('Plain Guard', 2))
    expect(screen.queryByTestId('edit-modal')).toBeNull()
    expect(screen.queryByTestId('soundoff-card')).toBeNull()
  })

  it('10. the legend explains the sources, the conflict ring and the suggestion', () => {
    renderIt()
    expect(screen.getByText(/DAR \/ SO \/ M/)).toBeInTheDocument()
    expect(screen.getByText(/amber ring — DAR and sound-off disagree/)).toBeInTheDocument()
    expect(screen.getByText(/faded — sounded off, no DAR entry yet/)).toBeInTheDocument()
  })

  it('11. darNotice renders as an amber status line', () => {
    renderIt({}, { darNotice: 'x' })
    const note = screen.getByText('x', { selector: 'p' })
    expect(note).toHaveAttribute('role', 'status')
    expect(note.className).toMatch(/amber/)
  })

  it('a plain (non-DAR) site shows no conflict ring, DAR chip, source mark or warning rows', () => {
    const p = makeProps({}, { rosterEditableDetachmentIds: ['det-9'] })
    p.detachmentBlocks = [{
      detachmentId: 'det-9', detachmentName: 'Plain Branch',
      guards: [{ guardId: 'g-7', guardName: 'Plain Guard', days: { [D2]: cell({ entryId: 'e-7' }) }, totalHours: 8 }],
      totalHours: 8, authByDate: {}, primarySa: null, clientGuardPool: [{ id: 'p' }],
    }] as never
    render(<DtrPivotTable {...(p as unknown as ComponentProps<typeof DtrPivotTable>)} />)
    const td = tdFor('Plain Guard', 2)
    expect(td.className).not.toMatch(/ring-amber/)
    expect(td.querySelector('.sr-only')).toBeNull()
    expect(screen.queryByTitle(/Hours come from the DAR/)).toBeNull()
    expect(screen.queryByText('DAR', { selector: 'span' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open DAR' })).toBeNull()
    expect(screen.queryByTestId('dar-warning-box')).toBeNull()
    expect(screen.queryByText(/sounded off with no DAR entry/)).toBeNull()
    expect(screen.queryByText(/amber ring — DAR and sound-off disagree/)).toBeNull()
    // and its + Add Guard stays
    expect(screen.getByRole('button', { name: '+ Add Guard' })).toBeInTheDocument()
  })

  it('a DAR site shows exactly one DAR chip (the plain Branch B has none)', () => {
    renderIt()
    expect(screen.getAllByTitle(/Hours come from the DAR/)).toHaveLength(1)
  })

  it('warning rows are phone-safe: a sticky box capped to the viewport inside the full-width cell', () => {
    renderIt()
    const boxes = screen.getAllByTestId('dar-warning-box')
    expect(boxes).toHaveLength(2)
    for (const b of boxes) {
      expect(b.className).toMatch(/\bsticky\b/)
      expect(b.className).toMatch(/left-0/)
      expect(b.className).toMatch(/\bw-full\b/)
      expect(b.className).toMatch(/max-w-\[calc\(100vw-4rem\)\]/)
      // never a fixed viewport width: that widened the auto-layout table on desktop (ledger #55)
      expect(b.className).not.toMatch(/(^|\s)w-\[calc/)
    }
  })
})

// #3259 / #61: the grid decides which cell is the viewer's own record and tells the edit modal; the modal tests pass the flag directly.
describe('DtrPivotTable own-record cells', () => {
  const OWN = 'abcdef01-0000-4000-8000-00000000000a'
  const OTHER = 'abcdef01-0000-4000-8000-00000000000b'
  const ownProps = () => makeProps({}, {
    isAdmin: false,
    viewer: { userId: 'u2', isAdmin: false, saDetachmentIds: ['det-1'], ownEmployeeIds: [OWN] },
    detachmentBlocks: [{
      detachmentId: 'det-1', detachmentName: 'Branch A',
      guards: [
        { guardId: OWN, guardName: 'Own Guard', days: { [D1]: cell({ entryId: 'e-own' }) }, totalHours: 8 },
        { guardId: OTHER, guardName: 'Colleague Guard', days: { [D1]: cell({ entryId: 'e-col' }) }, totalHours: 8 },
      ],
      totalHours: 16, authByDate: {}, primarySa: null, clientGuardPool: [{ id: 'p' }],
    }],
  })
  const openModal = (name: string, col: number) => {
    cleanup()
    render(<DtrPivotTable {...(ownProps() as unknown as ComponentProps<typeof DtrPivotTable>)} />)
    fireEvent.click(tdFor(name, col))
    return screen.getByTestId('edit-modal')
  }

  // FAILS IF the grid stops passing ownRecord (the modal defaults to false and shows the forbidden forms on the SA's own cell).
  it('flags the modal for the viewer\'s own manual entry and empty cell, and not for a colleague\'s', () => {
    for (const [name, col, mode] of [['Own Guard', 1, 'edit'], ['Own Guard', 2, 'create']] as const) {
      const m = openModal(name, col)
      expect(m.dataset.mode).toBe(mode)
      expect(m.dataset.own).toBe('true')
    }
    for (const [name, col, mode] of [['Colleague Guard', 1, 'edit'], ['Colleague Guard', 2, 'create']] as const) {
      const m = openModal(name, col)
      expect(m.dataset.mode).toBe(mode)
      expect(m.dataset.own).toBe('false')
    }
  })

  // FAILS IF the grid stops flagging the panel for the viewer's own open conflict (a supervisor gets Keep DAR / Use sound-off the server refuses, #66).
  it('flags the DAR conflict panel for the viewer\'s own open conflict cell, and not for a colleague\'s', () => {
    const conflictView = (guardId: string) => ({ ...view(guardId, null), workDate: D2 })
    const p = makeProps({}, {
      isAdmin: false,
      viewer: { userId: 'u2', isAdmin: false, saDetachmentIds: ['det-1'], ownEmployeeIds: [OWN] },
    })
    p.detachmentBlocks[0].guards = [
      { guardId: OWN, guardName: 'Own Guard', days: { [D2]: cell({ entryId: 'e-own', source: 'dar', darConflict: conflictView(OWN) }) }, totalHours: 8 },
      { guardId: OTHER, guardName: 'Colleague Guard', days: { [D2]: cell({ entryId: 'e-col', source: 'dar', darConflict: conflictView(OTHER) }) }, totalHours: 8 },
    ] as never
    for (const [name, own] of [['Own Guard', 'true'], ['Colleague Guard', 'false']] as const) {
      cleanup()
      render(<DtrPivotTable {...(p as unknown as ComponentProps<typeof DtrPivotTable>)} />)
      fireEvent.click(tdFor(name, 2))
      expect(screen.getByTestId('conflict-panel').dataset.own).toBe(own)
    }
  })
})

describe('needs-attention = one rule everywhere', () => {
  it('the per-SA "flagged" count includes cells whose only attention is an open DAR conflict', () => {
    const p = makeProps()
    ;(p.detachmentBlocks[0] as { primarySa: string | null }).primarySa = 'SA One'
    render(<DtrPivotTable {...(p as unknown as ComponentProps<typeof DtrPivotTable>)} />)
    // g-2 and g-3 carry an open conflict and no flag.
    expect(screen.getByText(/2 flagged/)).toBeInTheDocument()
  })

  it('an entry cell carries data-entry-date and its source tooltip; an empty day cell has neither', () => {
    renderIt()
    const entry = tdFor('Maria Santos', 1)
    expect(entry.dataset.entryDate).toBe(D1)
    expect(entry.title).toContain('Hours from sound-offs')
    // D2 is a day with no entry for this guard (only a faded DAR suggestion).
    expect(tdFor('Maria Santos', 2).hasAttribute('data-entry-date')).toBe(false)
    expect(tdFor('Pedro Cruz', 2).dataset.entryDate).toBe(D2)
  })

  const only = { confirmed: false, isExtension: false, flagType: null, edited: false, status: 'present', darConflict: { open: true } }
  it('the shared status filter keeps a cell whose only attention is an open DAR conflict', () => {
    expect(dtrCellMatchesStatusFilter(only, 'flagged')).toBe(true)
    expect(dtrCellMatchesStatusFilter({ ...only, darConflict: { open: false } }, 'flagged')).toBe(false)
    expect(dtrCellMatchesStatusFilter({ ...only, darConflict: null }, 'flagged')).toBe(false)
  })
})
