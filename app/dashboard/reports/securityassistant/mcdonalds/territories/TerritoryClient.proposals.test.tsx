// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { PLANET_SPORTS_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'
import type { TerritoryMapProps } from './TerritoryMapView'
import type { ProposalRow } from '@/lib/sa-territories/proposals'
import type { ClassifiedStore, ProposalSummary, StoreAssignee, TerritoryPageData, TerritoryRollup, TerritoryStore } from '@/lib/sa-territories/types'
import type { StoreRollup } from '@/lib/store-shifts/manpower-rollup'

// ---- stand-ins -------------------------------------------------------------------------------------------------------
const PATH = '/dashboard/reports/securityassistant/mcdonalds/territories'
const url = vi.hoisted(() => ({ query: '', listeners: new Set<() => void>() }))
const push = vi.fn()
const replace = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', async () => {
  const React = await import('react')
  return {
    useRouter: () => ({ push, replace, refresh }),
    usePathname: () => PATH,
    useSearchParams: () => {
      const q = React.useSyncExternalStore(
        (cb) => { url.listeners.add(cb); return () => url.listeners.delete(cb) },
        () => url.query,
        () => url.query,
      )
      return new URLSearchParams(q)
    },
  }
})
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

// The write actions are the boundary under test: every call is recorded and answered by hand.
const actions = vi.hoisted(() => ({
  setProposalRow: vi.fn(),
  clearProposalRows: vi.fn(),
  rebaseProposalRows: vi.fn(),
  revalidateTerritories: vi.fn(),
  createProposal: vi.fn(),
  renameProposal: vi.fn(),
  discardProposal: vi.fn(),
  importProposalRows: vi.fn(),
}))
vi.mock('./actions', () => actions)
const applyActions = vi.hoisted(() => ({ previewApply: vi.fn(), applyProposal: vi.fn() }))
vi.mock('./apply-actions', () => applyActions)

// Leaflet cannot run in jsdom: a stub draws one focusable button per pin (the real map marks its pin paths the same way,
// data-pin-id) and forwards clicks to onPinClick, which is only passed in Proposed mode.
vi.mock('./TerritoryMap.dynamic', () => ({
  default: ({ model, onPinClick, focusKey }: TerritoryMapProps) => (
    <div data-testid="territory-map" data-clickable={String(onPinClick !== undefined)} data-focus={focusKey ?? ''}>
      {model.pins.map((p) => (
        <button
          key={p.id}
          type="button"
          data-testid="pin"
          data-pin-id={p.id}
          data-sa-key={p.key}
          data-moved={String(p.moved)}
          data-moved-from={p.movedFrom ?? ''}
          onClick={() => onPinClick?.(p.id)}
        >
          {p.name}
        </button>
      ))}
    </div>
  ),
}))

import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import TerritoryClient, { type ProposalEditorData } from './TerritoryClient'

let currentHref = PATH
function installHistory() {
  const sync = (_s: unknown, _t: string, href?: string | URL | null) => {
    currentHref = String(href ?? PATH)
    url.query = new URL(currentHref, 'http://localhost').search.slice(1)
    url.listeners.forEach((l) => l())
  }
  vi.spyOn(window.history, 'replaceState').mockImplementation(sync)
  vi.spyOn(window.history, 'pushState').mockImplementation(sync)
}

// ---- fixtures --------------------------------------------------------------------------------------------------------
const store = (id: string, assignee: StoreAssignee, over: Partial<TerritoryStore> = {}): ClassifiedStore => ({
  assignee,
  store: {
    detachmentId: id, name: `Store ${id}`, storeCode: `C-${id}`, status: 'operational',
    lat: 14.1, lng: 121.1, area: 'Luzon', city: null, storeRegion: null,
    saEmployeeIds: assignee.kind === 'sa' ? [assignee.employeeId] : [],
    needsReview: assignee.kind === 'needs_review',
    needsReviewReason: assignee.kind === 'needs_review' ? 'Two SAs hold this store' : null,
    ...over,
  },
})
const rollStub = (id: string) =>
  ({ id, name: `Store ${id}`, area: 'Luzon', saRefs: [], netRelieverTotal: 0, vacancies: 0 }) as unknown as StoreRollup
const A: StoreAssignee = { kind: 'sa', employeeId: 'a' }
const B: StoreAssignee = { kind: 'sa', employeeId: 'b' }

function pageData(isAdmin = true): TerritoryPageData {
  return {
    stores: [store('s1', A), store('s2', A), store('s3', B), store('s4', { kind: 'needs_review' })],
    sas: [
      { employeeId: 'a', name: 'Ana Reyes', employeeType: 'sa', home: null },
      { employeeId: 'b', name: 'Ben Cruz', employeeType: 'sa', home: null },
    ],
    viewer: { isAdmin, ownEmployeeId: null, canSeeHomes: false },
    unmappedCount: 0,
    otherHomes: {},
  }
}
const proposal = (id: string, name: string): ProposalSummary => ({
  id, clientId: 'c1', name, note: null, status: 'draft', createdAt: null, updatedAt: null,
})
const P1 = proposal('p1', 'Q1 shuffle')
const move = (detachmentId: string, employeeId: string, base: string[]): ProposalRow => ({
  detachmentId, proposedEmployeeId: employeeId, proposedSaLabel: null, baseEmployeeIds: base,
})
const SAS = [
  { employeeId: 'a', name: 'Ana Reyes' },
  { employeeId: 'b', name: 'Ben Cruz' },
  { employeeId: 'c', name: 'Cy New' },
]
function editor(over: Partial<ProposalEditorData> = {}): ProposalEditorData {
  return { proposals: [P1], selected: null, sas: SAS, canCreateEmployee: true, ...over }
}
const selectedEditor = (rows: ProposalRow[] = []): ProposalEditorData =>
  editor({ selected: { proposal: P1, rows } })

const pin = (id: string) => document.querySelector<HTMLElement>(`[data-pin-id="${id}"]`) as HTMLElement
const toggle = (name: 'Current' | 'Proposed') => screen.getByRole('button', { name })
const settled = (row: ProposalRow) => ({ ok: true, data: { proposalId: 'p1', row } })

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset()
  for (const fn of Object.values(applyActions)) fn.mockReset()
  toast.success.mockReset()
  toast.error.mockReset()
  stubPing()
  push.mockReset(); replace.mockReset(); refresh.mockReset()
  actions.revalidateTerritories.mockResolvedValue({ ok: true, data: { revalidated: true } })
  __resetUrlParamsOptimistic()
  installHistory()
  currentHref = PATH
  url.query = ''
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------------------------------------------------
describe('who sees the editor', () => {
  it('a non-admin viewer gets no toggle, no panel and no clickable pins, even if editor data were passed', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData(false)} proposalEditor={selectedEditor()} />)
    expect(screen.queryByRole('group', { name: 'Map view' })).toBeNull()
    expect(screen.queryByTestId('proposal-panel')).toBeNull()
    expect(screen.getByTestId('territory-map').getAttribute('data-clickable')).toBe('false')
  })

  it('no editor data (every non-admin page) renders the plain page', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData(true)} />)
    expect(screen.queryByTestId('proposal-panel')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Proposed' })).toBeNull()
  })

  it('the Proposed toggle is disabled, with a tooltip, until a proposal is selected', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    expect((toggle('Proposed') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('proposed-toggle-wrap').getAttribute('title')).toMatch(/select or create a proposal/i)
    expect(toggle('Current').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('territory-map').getAttribute('data-clickable')).toBe('false')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('Proposed view', () => {
  it('opens on the proposal, flags moved stores, shows deltas, chips and the filter', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['a']), move('s4', 'b', [])])} />)
    expect(toggle('Proposed').getAttribute('aria-pressed')).toBe('true')
    expect(pin('s1').getAttribute('data-sa-key')).toBe('b')
    expect(pin('s1').getAttribute('data-moved')).toBe('true')
    expect(pin('s1').getAttribute('data-moved-from')).toBe('Ana Reyes')
    expect(pin('s2').getAttribute('data-moved')).toBe('false')

    const ana = screen.getAllByTestId('stats-row').find((r) => r.getAttribute('data-sa-key') === 'a') as HTMLElement
    expect(within(ana).getByTestId('store-count').textContent).toBe('2 → 1 (-1)')
    expect(ana.getAttribute('data-changed')).toBe('true')

    expect(screen.getByTestId('chip-moves').textContent).toBe('1 move')
    expect(screen.getByTestId('chip-stale').textContent).toBe('0 stale')
    expect(screen.getByTestId('chip-unresolved').textContent).toBe('0 unresolved')
    expect(screen.getByTestId('chip-review').textContent).toBe('1 needs review')

    fireEvent.click(screen.getByLabelText('Only stores that change SA'))
    expect(screen.getAllByTestId('pin').map((p) => p.getAttribute('data-pin-id'))).toEqual(['s1'])
  })

  // Proposed prints a change, not a count: both sides must hold the stores only the roll-up knows.
  it('an unchanged proposal totals the same stores as Current, those outside territories included', async () => {
    const rolls = ['s1', 's2', 's3', 's4', 'outside'].map(rollStub)
    const rollup: TerritoryRollup = { ok: true, stores: rolls, dq: [], noWindowIds: [], shiftCounts: {}, phonesUnavailable: false, storeGroups: null }
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} rollup={Promise.resolve(rollup)} />)
    })
    expect(toggle('Proposed').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('total-row').textContent).toContain('Total: 5 stores')
  })

  // A map still focused on an SA who has no row fades every pin, and there is no open row to close.
  it.each([
    ['a search removes the open row', [], 'a', () => fireEvent.change(screen.getByLabelText('Search store, city or SA'), { target: { value: 'Ben' } })],
    [
      'Current has no row for a proposal-only group',
      [{ detachmentId: 's2', proposedEmployeeId: null, proposedSaLabel: 'TBD Mia', baseEmployeeIds: ['a'] }],
      'label:TBD Mia',
      () => fireEvent.click(toggle('Current')),
    ],
  ])('the map drops the focus when %s', (_why, rows: ProposalRow[], key, leave) => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor(rows)} />)
    const focus = () => screen.getByTestId('territory-map').getAttribute('data-focus')
    fireEvent.click(document.querySelector(`li[data-sa-key="${key}"] button[aria-expanded]`) as HTMLElement)
    expect(focus()).toBe(key)
    leave()
    expect(focus()).toBe('')
  })

  it('Current shows the real assignments again and hides the filter', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['a'])])} />)
    fireEvent.click(toggle('Current'))
    expect(pin('s1').getAttribute('data-sa-key')).toBe('a')
    expect(pin('s1').getAttribute('data-moved')).toBe('false')
    expect(screen.queryByLabelText('Only stores that change SA')).toBeNull()
    expect(screen.getByTestId('territory-map').getAttribute('data-clickable')).toBe('false')
  })

  it('counts stale, unresolved and ineligible rows, and offers Rebase and Remove', () => {
    const rows: ProposalRow[] = [
      move('s1', 'b', ['b']), // stale: s1 is on a, the row was saved while it was on b
      { detachmentId: 's2', proposedEmployeeId: null, proposedSaLabel: 'TBD Mia', baseEmployeeIds: ['a'] },
      move('gone', 'b', []), // not in the current eligible set
    ]
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor(rows)} />)
    expect(screen.getByTestId('chip-stale').textContent).toBe('1 stale')
    expect(screen.getByTestId('chip-unresolved').textContent).toBe('1 unresolved')
    expect(screen.getByRole('button', { name: 'Rebase' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remove 1 ineligible row' })).toBeTruthy()
  })

  it('Rebase repaints from the returned rows and queues the one revalidation', async () => {
    actions.rebaseProposalRows.mockResolvedValue({
      ok: true,
      data: { proposalId: 'p1', rebased: 1, ineligible: [], needsReview: [], rows: [move('s1', 'b', ['a'])] },
    })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['b'])])} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Rebase' })))
    expect(actions.rebaseProposalRows).toHaveBeenCalledWith({ proposalId: 'p1' }, { revalidate: false })
    expect(screen.getByTestId('chip-stale').textContent).toBe('0 stale')
    expect(screen.getByTestId('proposal-notice').textContent).toContain('Rebased 1 move')
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('Rebase names the rebased rows that now propose the SA the store already has (they land under no change)', async () => {
    // s1 is on Ana today. The saved row proposes Ana but was based on Ben, so it is stale AND changes nothing.
    actions.rebaseProposalRows.mockResolvedValue({
      ok: true,
      data: { proposalId: 'p1', rebased: 2, ineligible: [], needsReview: [], rows: [move('s1', 'a', ['a']), move('s3', 'a', ['b'])] },
    })
    render(
      <TerritoryClient
        today="2026-11-12"
        data={pageData()}
        proposalEditor={selectedEditor([move('s1', 'a', ['b']), move('s3', 'a', ['a'])])}
      />,
    )
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Rebase' })))
    expect(screen.getByTestId('proposal-notice').textContent).toBe(
      'Rebased 2 moves; 1 now changes nothing (remove it with Remove no-change rows).',
    )
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('Rebase that updated nothing does not tell the admin a valid move changes nothing (the store went back to the row\'s base)', async () => {
    // The page still shows s1 on Ana, so the saved row (Ben -> Ana) looks like a no-change row; the server saw s1 back on Ben and rebased 0.
    actions.rebaseProposalRows.mockResolvedValue({
      ok: true,
      data: { proposalId: 'p1', rebased: 0, ineligible: [], needsReview: [], rows: [move('s1', 'a', ['b'])] },
    })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'a', ['b'])])} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Rebase' })))
    expect(screen.getByTestId('proposal-notice').textContent).toBe('Rebased 0 moves.')
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('Rebase takes "now changes nothing" from the server\'s own count: a stale tab whose rows another tab already rebased claims none', async () => {
    // This tab still holds s1 with base Ben; another tab already rebased it to Ana (who proposes Ana, so it is no change). This call
    // updated 0 rows and the server says no_change 0, so the notice must not say "1 now changes nothing" from the base diff.
    actions.rebaseProposalRows.mockResolvedValue({
      ok: true,
      data: { proposalId: 'p1', rebased: 0, noChange: 0, ineligible: [], needsReview: [], rows: [move('s1', 'a', ['a'])] },
    })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'a', ['b'])])} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Rebase' })))
    expect(screen.getByTestId('proposal-notice').textContent).toBe('Rebased 0 moves.')
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('Remove ineligible rows clears exactly those stores', async () => {
    actions.clearProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', detachmentIds: ['gone'], cleared: 1 } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('gone', 'b', [])])} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove 1 ineligible row' })))
    expect(actions.clearProposalRows).toHaveBeenCalledWith({ proposalId: 'p1', detachmentIds: ['gone'] }, { revalidate: false })
    expect(screen.queryByRole('button', { name: /ineligible/ })).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('store reassign card', () => {
  it('opens on a pin click in Proposed mode, with the Import button enabled for the selected proposal', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    expect((screen.getByRole('button', { name: 'Import' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(pin('s1'))
    const card = screen.getByTestId('store-reassign-popup')
    expect(within(card).getByTestId('popup-current').textContent).toBe('Today: Ana Reyes')
    expect(within(card).getByRole('option', { name: 'Ana Reyes (current)' })).toBeTruthy()
  })

  it('paints the move from the action result BEFORE any revalidation, then revalidates once for the whole burst', async () => {
    const first = deferred<ReturnType<typeof settled>>()
    actions.setProposalRow.mockReturnValueOnce(first.promise)
    actions.setProposalRow.mockResolvedValueOnce(settled(move('s2', 'c', ['a'])))
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)

    fireEvent.click(pin('s1'))
    fireEvent.change(screen.getByLabelText('Move to SA'), { target: { value: 'b' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move store' }))
    expect(actions.setProposalRow).toHaveBeenCalledWith(
      { proposalId: 'p1', detachmentId: 's1', employeeId: 'b', label: null },
      { revalidate: false },
    )
    // In flight: the card shows the busy state and nothing is painted yet.
    expect((screen.getByRole('button', { name: 'Saving…' }) as HTMLButtonElement).disabled).toBe(true)
    expect(pin('s1').getAttribute('data-sa-key')).toBe('a')

    await act(async () => first.resolve(settled(move('s1', 'b', ['a']))))
    // Painted from the result; the server has not been asked to re-render yet.
    expect(pin('s1').getAttribute('data-sa-key')).toBe('b')
    expect(pin('s1').getAttribute('data-moved')).toBe('true')
    expect(screen.queryByTestId('store-reassign-popup')).toBeNull()
    expect(actions.revalidateTerritories).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()

    // A second click inside the same burst.
    fireEvent.click(pin('s2'))
    fireEvent.change(screen.getByLabelText('Move to SA'), { target: { value: 'c' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Move store' })))
    expect(actions.setProposalRow).toHaveBeenLastCalledWith(
      { proposalId: 'p1', detachmentId: 's2', employeeId: 'c', label: null },
      { revalidate: false },
    )
    expect(pin('s2').getAttribute('data-sa-key')).toBe('c')
    expect(actions.revalidateTerritories).not.toHaveBeenCalled()

    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the "SA not in the app yet" path takes 1 to 80 characters and moves the store to a TBD label', async () => {
    actions.setProposalRow.mockResolvedValue(
      settled({ detachmentId: 's1', proposedEmployeeId: null, proposedSaLabel: 'TBD Mia', baseEmployeeIds: ['a'] }),
    )
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(pin('s1'))
    fireEvent.click(screen.getByLabelText('SA not in the app yet'))
    const field = screen.getByLabelText(/SA name \(not in the app yet\)/) as HTMLInputElement
    expect(field.maxLength).toBe(80)
    const submit = screen.getByRole('button', { name: 'Move store' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(field, { target: { value: '   ' } })
    expect(submit.disabled).toBe(true)
    fireEvent.change(field, { target: { value: ' TBD Mia ' } })
    expect(submit.disabled).toBe(false)
    await act(async () => fireEvent.click(submit))
    expect(actions.setProposalRow).toHaveBeenCalledWith(
      { proposalId: 'p1', detachmentId: 's1', employeeId: null, label: 'TBD Mia' },
      { revalidate: false },
    )
    expect(screen.getByTestId('chip-unresolved').textContent).toBe('1 unresolved')
  })

  it('Revert to current clears that store and repaints at once', async () => {
    actions.clearProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', detachmentIds: ['s1'], cleared: 1 } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['a'])])} />)
    fireEvent.click(pin('s1'))
    const card = screen.getByTestId('store-reassign-popup')
    expect(within(card).getByTestId('popup-proposed').textContent).toContain('Ben Cruz')
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: 'Revert to current' })))
    expect(actions.clearProposalRows).toHaveBeenCalledWith({ proposalId: 'p1', detachmentIds: ['s1'] }, { revalidate: false })
    expect(pin('s1').getAttribute('data-sa-key')).toBe('a')
    expect(screen.getByTestId('chip-moves').textContent).toBe('0 moves')
    expect(actions.revalidateTerritories).not.toHaveBeenCalled()
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('a needs-review store explains why and offers no controls', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(pin('s4'))
    const card = screen.getByTestId('store-reassign-popup')
    expect(within(card).getByTestId('popup-review').textContent).toContain('Two SAs hold this store')
    expect(within(card).queryByRole('button', { name: 'Move store' })).toBeNull()
  })

  it('Escape closes the card and focus returns to the pin', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    pin('s1').focus()
    fireEvent.click(pin('s1'))
    expect(document.activeElement).toBe(screen.getByLabelText('Move to SA'))
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(screen.queryByTestId('store-reassign-popup')).toBeNull()
    expect(document.activeElement).toBe(pin('s1'))
  })

  it('the Close button also returns focus to the pin', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(pin('s3'))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByTestId('store-reassign-popup')).toBeNull()
    expect(document.activeElement).toBe(pin('s3'))
  })

  it('a refused move shows the fixed sentence the action returned and keeps the card open', async () => {
    actions.setProposalRow.mockResolvedValue({ error: "That store is not an active McDonald's store, so it cannot be moved." })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(pin('s1'))
    fireEvent.change(screen.getByLabelText('Move to SA'), { target: { value: 'b' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Move store' })))
    expect(screen.getByTestId('popup-error').textContent).toContain('cannot be moved')
    expect(screen.getByTestId('store-reassign-popup')).toBeTruthy()
    expect(pin('s1').getAttribute('data-sa-key')).toBe('a')
  })

  it('a rejected call shows fixed retry text (never the exception), refreshes once and drops the batched revalidation', async () => {
    actions.setProposalRow.mockRejectedValue(new Error('ECONNRESET db.internal:5432 secret-detail'))
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(pin('s1'))
    fireEvent.change(screen.getByLabelText('Move to SA'), { target: { value: 'b' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Move store' })))
    const text = screen.getByTestId('popup-error').textContent ?? ''
    expect(text).toBe('Saving the move failed — check your connection and try again. It may already be saved.')
    expect(text).not.toContain('secret-detail')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(actions.revalidateTerritories).not.toHaveBeenCalled()
    await new Promise((r) => setTimeout(r, 1000))
    expect(actions.revalidateTerritories).not.toHaveBeenCalled()
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows and the fixed retry text stays', async () => {
    stubPing({ reachable: false })
    actions.setProposalRow.mockRejectedValue(new Error('ECONNRESET'))
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(pin('s1'))
    fireEvent.change(screen.getByLabelText('Move to SA'), { target: { value: 'b' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Move store' })))
    expect(screen.getByTestId('popup-error').textContent).toBe('Saving the move failed — check your connection and try again. It may already be saved.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByTestId('popup-error').textContent).toContain('It may already be saved.')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('ProposalPanel', () => {
  it('choosing a proposal NAVIGATES to ?proposal= (the server reads it), choosing none removes it', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    fireEvent.change(screen.getByLabelText('Proposal'), { target: { value: 'p1' } })
    expect(push).toHaveBeenCalledWith(`${PATH}?proposal=p1`, { scroll: false })
    expect(toggle('Proposed').getAttribute('aria-pressed')).toBe('false') // data has not landed: still the old view
  })

  it('create paints the new proposal into the list first, then navigates to it', async () => {
    actions.createProposal.mockResolvedValue({ ok: true, data: { proposal: proposal('p2', 'Fresh') } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    fireEvent.change(screen.getByLabelText('New proposal'), { target: { value: ' Fresh ' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create' })))
    expect(actions.createProposal).toHaveBeenCalledWith({ name: 'Fresh', clientKey: 'mcdo' })
    expect(within(screen.getByLabelText('Proposal')).getByRole('option', { name: 'Fresh' })).toBeTruthy()
    expect((screen.getByLabelText('Proposal') as HTMLSelectElement).value).toBe('p2')
    expect(push).toHaveBeenCalledWith(`${PATH}?proposal=p2`, { scroll: false })
  })

  it('on the Planet Sports page a new draft is created for Planet Sports (a McDo draft there would be invisible and wrong)', async () => {
    actions.createProposal.mockResolvedValue({ ok: true, data: { proposal: proposal('p2', 'Fresh') } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} client={PLANET_SPORTS_TERRITORY_CLIENT} />)
    fireEvent.change(screen.getByLabelText('New proposal'), { target: { value: 'Fresh' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create' })))
    expect(actions.createProposal).toHaveBeenCalledWith({ name: 'Fresh', clientKey: 'planet_sports' })
  })

  it('rename updates the list from the result', async () => {
    actions.renameProposal.mockResolvedValue({ ok: true, data: { proposalId: 'p1', name: 'Renamed' } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('Proposal name'), { target: { value: 'Renamed' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save name' })))
    expect(actions.renameProposal).toHaveBeenCalledWith({ proposalId: 'p1', name: 'Renamed' })
    expect(within(screen.getByLabelText('Proposal')).getByRole('option', { name: 'Renamed' })).toBeTruthy()
  })

  it('Discard goes through the confirm dialog and writes nothing until confirmed', async () => {
    actions.discardProposal.mockResolvedValue({ ok: true, data: { proposalId: 'p1' } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await dialog()
    expect(actions.discardProposal).not.toHaveBeenCalled()

    // Cancelling writes nothing either.
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(actions.discardProposal).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await dialog()
    await act(async () => fireEvent.click(await dialogBtn('Discard')))
    expect(actions.discardProposal).toHaveBeenCalledWith({ proposalId: 'p1' })
    expect(within(screen.getByLabelText('Proposal')).queryByRole('option', { name: 'Q1 shuffle' })).toBeNull()
    expect(push).toHaveBeenCalledWith(PATH, { scroll: false })
  })

  it('a failed create shows the fixed sentence and does not navigate', async () => {
    actions.createProposal.mockResolvedValue({ error: 'A draft proposal with that name already exists. Choose a different name.' })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    fireEvent.change(screen.getByLabelText('New proposal'), { target: { value: 'Q1 shuffle' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create' })))
    expect(screen.getByTestId('proposal-error').textContent).toContain('already exists')
    expect(push).not.toHaveBeenCalled()
  })

  it('a rejected create refreshes once (server reachable)', async () => {
    actions.createProposal.mockRejectedValue(new Error('ECONNRESET'))
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    fireEvent.change(screen.getByLabelText('New proposal'), { target: { value: 'Q1 shuffle' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create' })))
    expect(screen.getByTestId('proposal-error').textContent).toBe('Creating the proposal failed — check your connection and try again. It may already be created.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()
  })

  it('a rejected create with the server unreachable does not refresh: the connection toast shows and the fixed text stays', async () => {
    stubPing({ reachable: false })
    actions.createProposal.mockRejectedValue(new Error('ECONNRESET'))
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    fireEvent.change(screen.getByLabelText('New proposal'), { target: { value: 'Q1 shuffle' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create' })))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByTestId('proposal-error').textContent).toContain('It may already be created.')
    expect(push).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('import', () => {
  const CSV = ['Store Code,SA Name', 'C-s1,Ben Cruz', 'C-s2,Cy New'].join('\r\n')
  const pickCsv = (content = CSV) =>
    fireEvent.change(screen.getByLabelText('File'), { target: { files: [new File([content], 'moves.csv', { type: 'text/csv' })] } })

  it('the Import button stays disabled until a proposal is selected', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    expect((screen.getByRole('button', { name: 'Import' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('imports in one call, paints the read-back rows at once, announces the count, then revalidates once', async () => {
    const rows = [move('s1', 'b', ['a']), move('s2', 'c', ['a'])]
    actions.importProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', upserted: 2, rows } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    expect(pin('s1').getAttribute('data-moved')).toBe('false')

    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    pickCsv()
    await screen.findByTestId('import-preview')
    expect(screen.getByRole('heading', { name: 'Matched (2)' })).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 2 moves to Q1 shuffle' })))

    expect(actions.importProposalRows).toHaveBeenCalledTimes(1)
    expect(actions.importProposalRows).toHaveBeenCalledWith(
      {
        proposalId: 'p1',
        rows: [
          { detachment_id: 's1', employee_id: 'b', label: null },
          { detachment_id: 's2', employee_id: 'c', label: null },
        ],
      },
      { revalidate: false },
    )
    expect(screen.queryByTestId('import-dialog')).toBeNull()
    expect(pin('s1').getAttribute('data-sa-key')).toBe('b')
    expect(pin('s2').getAttribute('data-sa-key')).toBe('c')
    expect(screen.getByTestId('chip-moves').textContent).toBe('2 moves')
    expect(toast.success).toHaveBeenCalledWith('Added 2 moves to the proposal.')
    expect(actions.revalidateTerritories).not.toHaveBeenCalled()
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the toast counts only real moves and names the imported stores that keep their current SA', async () => {
    // s1 has a saved move to Ben; the sheet names Ana (s1's current SA) to replace it, so s1 lands under "no change".
    const sheet = ['Store Code,SA Name', 'C-s1,Ana Reyes', 'C-s2,Cy New', 'C-s3,Cy New'].join('\r\n')
    const rows = [move('s1', 'a', ['a']), move('s2', 'c', ['a']), move('s3', 'c', ['b'])]
    actions.importProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', upserted: 3, rows } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['a'])])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    pickCsv(sheet)
    await screen.findByTestId('import-preview')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 3 moves to Q1 shuffle' })))
    expect(screen.getByTestId('chip-moves').textContent).toBe('2 moves')
    expect(toast.success).toHaveBeenCalledWith('Added 2 moves to the proposal. 1 store keeps its current SA (shown as no change).')
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('the toast reports the import\'s own totals, not rows read back after another editor changed the same store', async () => {
    // The import wrote one real move (s2 -> Cy) and one no-change row (s1 -> Ana). By read-back time another editor had moved s1 to Ben
    // and s2 to Ana in this proposal, which would read as "2 moves"; the server's totals (1 move, 1 no change) win.
    actions.importProposalRows.mockResolvedValue({
      ok: true,
      data: { proposalId: 'p1', upserted: 2, moves: 1, noChange: 1, rows: [move('s1', 'b', ['a']), move('s2', 'b', ['a'])] },
    })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['a'])])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    pickCsv(['Store Code,SA Name', 'C-s1,Ana Reyes', 'C-s2,Cy New'].join('\r\n'))
    await screen.findByTestId('import-preview')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 2 moves to Q1 shuffle' })))
    expect(toast.success).toHaveBeenCalledWith('Added 1 move to the proposal. 1 store keeps its current SA (shown as no change).')
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('classifies an imported row by the base the server saved when the store changed SA after the page loaded', async () => {
    // The page still shows s2 on Ana, but Ben took it over before the commit: the saved row (base Ben) proposing Ben changes nothing.
    actions.importProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', upserted: 1, rows: [move('s2', 'b', ['b'])] } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    pickCsv(['Store Code,SA Name', 'C-s2,Ben Cruz'].join('\r\n'))
    await screen.findByTestId('import-preview')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 1 move to Q1 shuffle' })))
    expect(toast.success).toHaveBeenCalledWith('No new moves. 1 store keeps its current SA (shown as no change).')
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('without read-back rows the toast does not claim the saved rows are all moves', async () => {
    actions.importProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', upserted: 2, rows: null } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    pickCsv()
    await screen.findByTestId('import-preview')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 2 moves to Q1 shuffle' })))
    expect(toast.success).toHaveBeenCalledWith('Saved 2 rows to the proposal.')
  })

  it('R3-F2: a sheet row naming the SA who covers the store is "already covered" when the saved row is a no-change row, but a match when the saved row is a real move', async () => {
    const sheet = ['Store Code,SA Name', 'C-s1,Ana Reyes'].join('\r\n')
    // s1 is Ana's today: the saved row s1 -> Ana changes nothing, so importing "Ana" again adds nothing.
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'a', ['a'])])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    pickCsv(sheet)
    await screen.findByTestId('import-preview')
    expect(screen.getByRole('heading', { name: 'Matched (0)' })).toBeTruthy()
    expect(within(screen.getByTestId('import-rejected')).getByText(/Already covered by this SA/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Add 0 moves to Q1 shuffle' }) as HTMLButtonElement).disabled).toBe(true)
    cleanup()

    // The saved row moves s1 to Ben: naming Ana now replaces that move, so it is a real change.
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['a'])])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    pickCsv(sheet)
    await screen.findByTestId('import-preview')
    expect(screen.getByRole('heading', { name: 'Matched (1)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add 1 move to Q1 shuffle' })).toBeTruthy()
  })

  it('a refused import writes nothing locally and owes no revalidation', async () => {
    actions.importProposalRows.mockResolvedValue({
      error: 'Some rows were refused, so nothing was imported. Fix them and import again.',
      refused: [{ index: 0, detachmentId: 's1', problem: 'inactive_target' }],
    })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    pickCsv()
    await screen.findByTestId('import-preview')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add 2 moves to Q1 shuffle' })))

    expect(within(screen.getByTestId('import-refused')).getByText(/Row 2, Store s1: This SA is no longer active\./)).toBeTruthy()
    expect(pin('s1').getAttribute('data-moved')).toBe('false')
    expect(screen.getByTestId('chip-moves').textContent).toBe('0 moves')
    expect(toast.success).not.toHaveBeenCalled()
    await new Promise((r) => setTimeout(r, 1200))
    expect(actions.revalidateTerritories).not.toHaveBeenCalled()
  })

  it('Escape closes the dialog and focus returns to the Import button', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    const button = screen.getByRole('button', { name: 'Import' })
    button.focus()
    fireEvent.click(button)
    expect(screen.getByTestId('import-dialog')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('import-dialog')).toBeNull()
    expect(document.activeElement).toBe(button)
    expect(actions.importProposalRows).not.toHaveBeenCalled()
  })
})

describe('create-employee link for label-only (TBD) SAs', () => {
  const HREF = '/dashboard/admin/human-resources/employees/new'
  const tbdRows: ProposalRow[] = [
    { detachmentId: 's1', proposedEmployeeId: null, proposedSaLabel: 'TBD Mia', baseEmployeeIds: ['a'] },
  ]

  it('links the SA row and the reassign card to the employee form when the viewer may use it', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor(tbdRows)} />)
    const stats = screen.getByTestId('stats-create-employee')
    expect(stats.textContent).toBe('Not in the app yet — create the employee, then assign')
    expect(within(stats).getByRole('link', { name: 'create the employee' }).getAttribute('href')).toBe(HREF)
    fireEvent.click(pin('s1'))
    const card = screen.getByTestId('popup-create-employee')
    expect(within(card).getByRole('link', { name: 'create the employee' }).getAttribute('href')).toBe(HREF)
  })

  it('the label path of the card shows the hint while typing the name', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(pin('s1'))
    expect(screen.queryByTestId('not-in-app-note')).toBeNull()
    fireEvent.click(screen.getByLabelText('SA not in the app yet'))
    const note = screen.getByTestId('not-in-app-note')
    expect(within(note).getByRole('link', { name: 'create the employee' }).getAttribute('href')).toBe(HREF)
  })

  it('without HR edit rights the same words show but nothing links to the form', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={{ ...selectedEditor(tbdRows), canCreateEmployee: false }} />)
    expect(screen.getByTestId('stats-create-employee').textContent).toContain('Not in the app yet')
    expect(screen.queryByRole('link', { name: 'create the employee' })).toBeNull()
    fireEvent.click(pin('s1'))
    expect(screen.queryByRole('link', { name: 'create the employee' })).toBeNull()
  })

  it('a proposal with no TBD label shows no hint at all', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['a'])])} />)
    expect(screen.queryByTestId('not-in-app-note')).toBeNull()
  })
})

describe('stores not on the map', () => {
  const withUnmapped = (): TerritoryPageData => {
    const d = pageData()
    return {
      ...d,
      stores: [
        ...d.stores,
        store('s5', A, { lat: null, lng: null }),
        store('s6', { kind: 'unassigned' }, { lat: null, lng: null }),
        store('s7', { kind: 'needs_review' }, { lat: null, lng: null }),
      ],
      unmappedCount: 3,
    }
  }

  it('lists eligible stores without coordinates in Proposed mode only, never a needs-review one', () => {
    render(<TerritoryClient today="2026-11-12" data={withUnmapped()} proposalEditor={selectedEditor()} />)
    const list = screen.getByTestId('unmapped-stores-list')
    expect(within(list).getByRole('heading').textContent).toBe('Stores not on the map (2)')
    expect(within(list).getByText('Store s5 (C-s5)')).toBeTruthy()
    expect(within(list).getByText('Ana Reyes')).toBeTruthy()
    expect(within(list).getByText('No SA')).toBeTruthy()
    expect(within(list).queryByText(/Store s7/)).toBeNull()
    fireEvent.click(toggle('Current'))
    expect(screen.queryByTestId('unmapped-stores-list')).toBeNull()
  })

  it('opens the same reassign card from the button and saves the move without an import', async () => {
    actions.setProposalRow.mockResolvedValue(settled(move('s5', 'b', ['a'])))
    render(<TerritoryClient today="2026-11-12" data={withUnmapped()} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reassign Store s5' }))
    const card = screen.getByTestId('store-reassign-popup')
    expect(within(card).getByTestId('popup-current').textContent).toBe('Today: Ana Reyes')
    fireEvent.change(screen.getByLabelText('Move to SA'), { target: { value: 'b' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Move store' })))
    expect(actions.setProposalRow).toHaveBeenCalledWith(
      { proposalId: 'p1', detachmentId: 's5', employeeId: 'b', label: null },
      { revalidate: false },
    )
    expect(screen.queryByTestId('store-reassign-popup')).toBeNull()
    // The list now shows the proposed cover, and focus went back to the button that opened the card.
    expect(within(screen.getByTestId('unmapped-stores-list')).getByText('Ben Cruz')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reassign Store s5' }))
  })

  it('no list when every store has a location', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    expect(screen.queryByTestId('unmapped-stores-list')).toBeNull()
  })
})

describe('Suggest balance', () => {
  // a lives at 14.00 and covers s1..s3 (s1 is up by b's home); b lives at 14.10 and covers s4. Synthetic coordinates.
  const homeData = (): TerritoryPageData => {
    const at = (lat: number | null) => ({ lat, lng: lat === null ? null : 121 })
    return {
      stores: [
        store('s1', A, at(14.09)), store('s2', A, at(14.0)), store('s3', A, at(14.0)),
        store('s4', B, at(14.1)), store('s5', A, at(null)),
      ],
      sas: [
        { employeeId: 'a', name: 'Ana Reyes', employeeType: 'sa', home: { lat: 14.0, lng: 121, approximate: false } },
        { employeeId: 'b', name: 'Ben Cruz', employeeType: 'sa', home: { lat: 14.1, lng: 121, approximate: false } },
        { employeeId: 'c', name: 'Cy New', employeeType: 'sa', home: null },
      ],
      viewer: { isAdmin: true, ownEmployeeId: null, canSeeHomes: true },
      unmappedCount: 1,
      otherHomes: {},
    }
  }
  const open = () => {
    render(<TerritoryClient today="2026-11-12" data={homeData()} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Suggest balance' }))
    return screen.getByTestId('balance-suggestions')
  }

  it('is a Proposed-mode control: present with a proposal open, gone in Current mode', () => {
    render(<TerritoryClient today="2026-11-12" data={homeData()} proposalEditor={selectedEditor()} />)
    expect(screen.getByRole('button', { name: 'Suggest balance' })).toBeTruthy()
    fireEvent.click(toggle('Current'))
    expect(screen.queryByRole('button', { name: 'Suggest balance' })).toBeNull()
  })

  it('lists the suggestion with the SAs, counts and distances, and the skipped counts, without writing anything', () => {
    const list = open()
    const rows = within(list).getAllByTestId('balance-suggestion')
    expect(rows).toHaveLength(1)
    expect(rows[0].getAttribute('data-store-id')).toBe('s1')
    expect(rows[0].textContent).toContain('Ana Reyes (4 → 3) to Ben Cruz (1 → 2)')
    expect(within(list).getByTestId('balance-skipped').textContent).toBe(
      'Skipped: 1 store has no map location; 1 SA has no home pin.',
    )
    expect(actions.setProposalRow).not.toHaveBeenCalled()
  })

  it('"Add to proposal" saves that one move with revalidate:false, paints it, and the one revalidation follows', async () => {
    actions.setProposalRow.mockResolvedValue(settled(move('s1', 'b', ['a'])))
    const list = open()
    await act(async () => fireEvent.click(within(list).getByRole('button', { name: 'Add Store s1 to proposal' })))
    expect(actions.setProposalRow).toHaveBeenCalledWith(
      { proposalId: 'p1', detachmentId: 's1', employeeId: 'b', label: null },
      { revalidate: false },
    )
    expect(pin('s1').getAttribute('data-sa-key')).toBe('b')
    expect(screen.getByTestId('balance-empty')).toBeTruthy()
    expect(actions.revalidateTerritories).not.toHaveBeenCalled()
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('"Add all" adds every suggestion in order and revalidates once for the burst', async () => {
    // 4 vs 0 (b covers nothing): two moves, as the running counts allow.
    const d = homeData()
    d.stores = [store('s1', A, { lat: 14.09, lng: 121 }), store('s2', A, { lat: 14.08, lng: 121 }), store('s3', A, { lat: 14.07, lng: 121 }), store('s4', A, { lat: 14.06, lng: 121 })]
    actions.setProposalRow.mockImplementation(async (a: { detachmentId: string }) => settled(move(a.detachmentId, 'b', ['a'])))
    render(<TerritoryClient today="2026-11-12" data={d} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Suggest balance' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add all' })))
    expect(actions.setProposalRow.mock.calls.map((c) => c[0].detachmentId)).toEqual(['s1', 's2'])
    expect(actions.setProposalRow.mock.calls.every((c) => c[1].revalidate === false)).toBe(true)
    expect(screen.getByTestId('proposal-notice').textContent).toBe('Added 2 suggested moves to the proposal.')
    await waitFor(() => expect(actions.revalidateTerritories).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('a refused move in "Add all" stops there and shows the refusal text', async () => {
    const d = homeData()
    d.stores = [store('s1', A, { lat: 14.09, lng: 121 }), store('s2', A, { lat: 14.08, lng: 121 }), store('s3', A, { lat: 14.07, lng: 121 }), store('s4', A, { lat: 14.06, lng: 121 })]
    actions.setProposalRow.mockResolvedValueOnce(settled(move('s1', 'b', ['a'])))
    actions.setProposalRow.mockResolvedValueOnce({ error: 'That store changed. Reload and try again.' })
    render(<TerritoryClient today="2026-11-12" data={d} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Suggest balance' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add all' })))
    expect(actions.setProposalRow).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('proposal-notice').textContent).toContain('Added 1 of')
    expect(screen.getByTestId('proposal-error').textContent).toBe('That store changed. Reload and try again.')
  })
})

describe('Copy link', () => {
  const setClipboard = (value: unknown) =>
    Object.defineProperty(navigator, 'clipboard', { value, configurable: true })
  afterEach(() => setClipboard(undefined))

  it('is disabled until a proposal is selected', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    expect((screen.getByRole('button', { name: 'Copy link' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('copies this page address with ?proposal=<id> and says so', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard({ writeText })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy link' })))
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}${PATH}?proposal=p1`)
    expect(screen.getByTestId('proposal-notice').textContent).toContain('Link copied')
    expect(screen.queryByTestId('share-fallback')).toBeNull()
  })

  it('falls back to a selected read-only field when the clipboard is missing', async () => {
    setClipboard(undefined)
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy link' })))
    const field = within(screen.getByTestId('share-fallback')).getByRole('textbox') as HTMLInputElement
    expect(field.readOnly).toBe(true)
    expect(field.value).toBe(`${window.location.origin}${PATH}?proposal=p1`)
  })

  it('falls back the same way when the clipboard refuses', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy link' })))
    expect((within(screen.getByTestId('share-fallback')).getByRole('textbox') as HTMLInputElement).value).toContain('?proposal=p1')
    expect(screen.queryByTestId('proposal-notice')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Review round 1 (PR #1886)
describe('R1-B1: "Add all" stays on the proposal it started in', () => {
  const four = (): TerritoryPageData => {
    const d = pageData()
    d.stores = [
      store('s1', A, { lat: 14.09, lng: 121 }), store('s2', A, { lat: 14.08, lng: 121 }),
      store('s3', A, { lat: 14.07, lng: 121 }), store('s4', A, { lat: 14.06, lng: 121 }),
    ]
    d.sas = [
      { employeeId: 'a', name: 'Ana Reyes', employeeType: 'sa', home: { lat: 14.0, lng: 121, approximate: false } },
      { employeeId: 'b', name: 'Ben Cruz', employeeType: 'sa', home: { lat: 14.1, lng: 121, approximate: false } },
    ]
    d.viewer = { isAdmin: true, ownEmployeeId: null, canSeeHomes: true }
    return d
  }
  const P2 = proposal('p2', 'Other draft')

  it('disables the proposal selector and Create while the batch runs', async () => {
    const first = deferred<ReturnType<typeof settled>>()
    actions.setProposalRow.mockReturnValueOnce(first.promise)
    actions.setProposalRow.mockResolvedValue(settled(move('s2', 'b', ['a'])))
    render(<TerritoryClient today="2026-11-12" data={four()} proposalEditor={editor({ proposals: [P1, P2], selected: { proposal: P1, rows: [] } })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Suggest balance' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add all' })))
    expect((screen.getByLabelText('Proposal') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText('New proposal') as HTMLInputElement).disabled).toBe(true)
    await act(async () => first.resolve(settled(move('s1', 'b', ['a']))))
    await waitFor(() => expect((screen.getByLabelText('Proposal') as HTMLSelectElement).disabled).toBe(false))
  })

  it('stops the batch when the selection changes under it: nothing is written into the other proposal', async () => {
    const first = deferred<ReturnType<typeof settled>>()
    actions.setProposalRow.mockReturnValueOnce(first.promise)
    actions.setProposalRow.mockResolvedValue(settled(move('s2', 'b', ['a'])))
    const { rerender } = render(
      <TerritoryClient today="2026-11-12" data={four()} proposalEditor={editor({ proposals: [P1, P2], selected: { proposal: P1, rows: [] } })} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Suggest balance' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add all' })))
    // The address changes under the batch (Back / a link): proposal p2 lands while the first write is in flight.
    rerender(
      <TerritoryClient today="2026-11-12" data={four()} proposalEditor={editor({ proposals: [P1, P2], selected: { proposal: P2, rows: [] } })} />,
    )
    await act(async () => first.resolve(settled(move('s1', 'b', ['a']))))
    await waitFor(() => expect(screen.getByTestId('proposal-notice')).toBeTruthy())
    expect(actions.setProposalRow).toHaveBeenCalledTimes(1)
    expect(actions.setProposalRow.mock.calls.every((c) => c[0].proposalId === 'p1')).toBe(true)
    expect(screen.getByTestId('proposal-notice').textContent).toContain('proposal changed')
  })
})

describe('R1-B2: nothing mutates the old proposal while a new one is loading', () => {
  const P2 = proposal('p2', 'Other draft')
  const staleRows = [move('s1', 'b', ['b']), move('gone', 'b', [])]

  it('hides the chips and the row controls the moment another proposal is chosen', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor({ proposals: [P1, P2], selected: { proposal: P1, rows: staleRows } })} />)
    expect(screen.getByRole('button', { name: 'Rebase' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Proposal'), { target: { value: 'p2' } })
    expect(push).toHaveBeenCalledWith(`${PATH}?proposal=p2`, { scroll: false })
    expect(screen.queryByTestId('proposal-chips')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Rebase' })).toBeNull()
    expect(screen.queryByRole('button', { name: /ineligible/ })).toBeNull()
    expect(screen.getByTestId('proposal-loading')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Import' }) as HTMLButtonElement).disabled).toBe(true)
    expect(actions.rebaseProposalRows).not.toHaveBeenCalled()
    expect(actions.clearProposalRows).not.toHaveBeenCalled()
  })

  it('shows the chips again once the new proposal has landed', () => {
    const { rerender } = render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor({ proposals: [P1, P2], selected: { proposal: P1, rows: staleRows } })} />)
    fireEvent.change(screen.getByLabelText('Proposal'), { target: { value: 'p2' } })
    rerender(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor({ proposals: [P1, P2], selected: { proposal: P2, rows: [] } })} />)
    expect(screen.queryByTestId('proposal-loading')).toBeNull()
    expect(screen.getByTestId('chip-moves').textContent).toBe('0 moves')
  })
})

describe('R1-B3: a saved move on a needs-review store can always be removed', () => {
  const withReviewRows = (): TerritoryPageData => {
    const d = pageData()
    return { ...d, stores: [...d.stores, store('s7', { kind: 'needs_review' }, { lat: null, lng: null })], unmappedCount: 1 }
  }
  const rows = [move('s4', 'b', []), move('s7', 'b', [])]

  it('the card of a needs-review store with a saved move offers "Revert to current" and clears it', async () => {
    actions.clearProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', detachmentIds: ['s4'], cleared: 1 } })
    render(<TerritoryClient today="2026-11-12" data={withReviewRows()} proposalEditor={selectedEditor(rows)} />)
    fireEvent.click(pin('s4'))
    const card = screen.getByTestId('store-reassign-popup')
    expect(within(card).queryByRole('button', { name: 'Move store' })).toBeNull()
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: 'Revert to current' })))
    expect(actions.clearProposalRows).toHaveBeenCalledWith({ proposalId: 'p1', detachmentIds: ['s4'] }, { revalidate: false })
  })

  it('a needs-review store WITHOUT a saved move still offers nothing to revert', () => {
    render(<TerritoryClient today="2026-11-12" data={withReviewRows()} proposalEditor={selectedEditor([])} />)
    fireEvent.click(pin('s4'))
    expect(within(screen.getByTestId('store-reassign-popup')).queryByRole('button', { name: 'Revert to current' })).toBeNull()
  })

  it('"Remove N rows on stores that need review" clears exactly those stores in one call', async () => {
    actions.clearProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', detachmentIds: ['s4', 's7'], cleared: 2 } })
    render(<TerritoryClient today="2026-11-12" data={withReviewRows()} proposalEditor={selectedEditor([...rows, move('s1', 'b', ['a'])])} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove 2 rows on stores that need review' })))
    expect(actions.clearProposalRows).toHaveBeenCalledTimes(1)
    const arg = actions.clearProposalRows.mock.calls[0][0]
    expect([...arg.detachmentIds].sort()).toEqual(['s4', 's7'])
    expect(screen.queryByRole('button', { name: /need review/ })).toBeNull()
    expect(screen.getByTestId('chip-moves').textContent).toBe('1 move')
  })

  it('the review list gets an "Open saved move" button for stores with a row, also those without coordinates', async () => {
    actions.clearProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', detachmentIds: ['s7'], cleared: 1 } })
    render(<TerritoryClient today="2026-11-12" data={withReviewRows()} proposalEditor={selectedEditor([move('s7', 'b', [])])} />)
    const list = screen.getByTestId('needs-review-list')
    expect(within(list).queryByRole('button', { name: 'Open saved move for Store s4' })).toBeNull()
    fireEvent.click(within(list).getByRole('button', { name: 'Open saved move for Store s7' }))
    const card = screen.getByTestId('store-reassign-popup')
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: 'Revert to current' })))
    expect(actions.clearProposalRows).toHaveBeenCalledWith({ proposalId: 'p1', detachmentIds: ['s7'] }, { revalidate: false })
  })

  it('R2-F3: focus returns to the open button when the card closes, or to the review list once the move is reverted', async () => {
    actions.clearProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', detachmentIds: ['s7'], cleared: 1 } })
    render(<TerritoryClient today="2026-11-12" data={withReviewRows()} proposalEditor={selectedEditor([move('s7', 'b', [])])} />)
    const open = () => within(screen.getByTestId('needs-review-list')).getByRole('button', { name: 'Open saved move for Store s7' })
    // Closing without reverting: the button is still there, so it takes focus back.
    open().focus()
    fireEvent.click(open())
    fireEvent.click(within(screen.getByTestId('store-reassign-popup')).getByRole('button', { name: 'Close' }))
    expect(document.activeElement).toBe(open())
    // Reverting removes the button; focus falls back to the review list, not the page body.
    fireEvent.click(open())
    await act(async () => fireEvent.click(within(screen.getByTestId('store-reassign-popup')).getByRole('button', { name: 'Revert to current' })))
    expect(screen.queryByTestId('store-reassign-popup')).toBeNull()
    expect(within(screen.getByTestId('needs-review-list')).queryByRole('button', { name: /Open saved move/ })).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('needs-review-list'))
  })

  it('R3-F1: a needs-review store with coordinates but no pin on the map gets focus back on its open button, not the whole list', () => {
    render(<TerritoryClient today="2026-11-12" data={withReviewRows()} proposalEditor={selectedEditor([move('s4', 'b', []), move('s1', 'b', ['a'])])} />)
    // Review rows are never "moved", so ticking the filter takes the s4 pin off the map while its list row stays.
    fireEvent.click(screen.getByLabelText('Only stores that change SA'))
    expect(pin('s4')).toBeNull()
    const open = () => within(screen.getByTestId('needs-review-list')).getByRole('button', { name: 'Open saved move for Store s4' })
    fireEvent.click(open())
    fireEvent.click(within(screen.getByTestId('store-reassign-popup')).getByRole('button', { name: 'Close' }))
    expect(document.activeElement).toBe(open())
  })
})

describe('R1-B4: free SAs keep their home', () => {
  it('a free SA with a saved home is a Suggest-balance target', () => {
    const d = pageData()
    d.stores = [
      store('s1', A, { lat: 14.09, lng: 121 }), store('s2', A, { lat: 14.08, lng: 121 }),
      store('s3', A, { lat: 14.07, lng: 121 }), store('s4', A, { lat: 14.06, lng: 121 }),
    ]
    d.sas = [{ employeeId: 'a', name: 'Ana Reyes', employeeType: 'sa', home: { lat: 14.0, lng: 121, approximate: false } }]
    d.viewer = { isAdmin: true, ownEmployeeId: null, canSeeHomes: true }
    d.otherHomes = { b: { lat: 14.1, lng: 121, approximate: false } }
    render(<TerritoryClient today="2026-11-12" data={d} proposalEditor={selectedEditor()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Suggest balance' }))
    const rows = screen.getAllByTestId('balance-suggestion')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0].textContent).toContain('Ben Cruz')
  })
})

describe('R1 follow-ups: unavailable targets and no-change rows', () => {
  it('counts moves whose target SA is no longer pickable, and flags them on the card', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'ghost', ['a']), move('s2', 'b', ['a'])])} />)
    expect(screen.getByTestId('chip-unavailable').textContent).toBe('1 target no longer available')
    fireEvent.click(pin('s1'))
    expect(within(screen.getByTestId('store-reassign-popup')).getByTestId('popup-unavailable').textContent).toMatch(/pick another SA or revert/i)
  })

  it('no unavailable chip when every target is still pickable', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s2', 'b', ['a'])])} />)
    expect(screen.queryByTestId('chip-unavailable')).toBeNull()
  })

  it('shows an "N no change" chip with a button that removes those rows', async () => {
    actions.clearProposalRows.mockResolvedValue({ ok: true, data: { proposalId: 'p1', detachmentIds: ['s1'], cleared: 1 } })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'a', ['a']), move('s3', 'a', ['b'])])} />)
    expect(screen.getByTestId('chip-no-change').textContent).toBe('1 no change')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove 1 no-change row' })))
    expect(actions.clearProposalRows).toHaveBeenCalledWith({ proposalId: 'p1', detachmentIds: ['s1'] }, { revalidate: false })
    expect(screen.queryByTestId('chip-no-change')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('Apply', () => {
  const HASH = 'd41d8cd98f00b204e9800998ecf8427e'
  const dryRun = {
    ok: true,
    data: {
      kind: 'preview',
      diffHash: HASH,
      changes: [{ detachmentId: 's1', storeName: 'Store s1', storeCode: 'C-s1', fromEmployeeId: 'a', fromName: 'Ana Reyes', toEmployeeId: 'b', toName: 'Ben Cruz' }],
      alreadyInPlace: [],
    },
  }

  it('is disabled until a proposal is selected', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={editor()} />)
    expect((screen.getByRole('button', { name: 'Apply…' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('is absent for a non-admin viewer', () => {
    render(<TerritoryClient today="2026-11-12" data={pageData(false)} proposalEditor={selectedEditor()} />)
    expect(screen.queryByRole('button', { name: 'Apply…' })).toBeNull()
  })

  it('review, confirm, then a success banner with counts and a Manpower link; the applied proposal leaves the list', async () => {
    applyActions.previewApply.mockResolvedValue(dryRun)
    applyActions.applyProposal.mockResolvedValue({
      ok: true,
      data: { kind: 'applied', alreadyApplied: false, result: { storesChanged: 1, storesAlreadyInPlace: 0, diffHash: HASH } },
    })
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s1', 'b', ['a'])])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Apply…' }))
    await dialog()
    expect(applyActions.previewApply).toHaveBeenCalledWith({ proposalId: 'p1' })
    const confirm = await dialogBtn('Apply 1 change')
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false))
    expect(applyActions.applyProposal).not.toHaveBeenCalled()

    await act(async () => fireEvent.click(confirm))
    expect(applyActions.applyProposal).toHaveBeenCalledWith({ proposalId: 'p1', expectedDiffHash: HASH })
    const banner = await screen.findByTestId('apply-success')
    expect(banner.textContent).toContain('Applied "Q1 shuffle": 1 store changed SA')
    expect(within(banner).getByRole('link', { name: 'Open Manpower' }).getAttribute('href')).toBe(
      '/dashboard/reports/securityassistant/mcdonalds/manpower',
    )
    expect(within(screen.getByLabelText('Proposal')).queryByRole('option', { name: 'Q1 shuffle' })).toBeNull()
    expect(push).toHaveBeenCalledWith(PATH, { scroll: false })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    fireEvent.click(within(banner).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByTestId('apply-success')).toBeNull()
  })

  it('a stale or unresolved row blocks it with reasons and never asks the server', async () => {
    const unresolved: ProposalRow = { detachmentId: 's2', proposedEmployeeId: null, proposedSaLabel: 'New SA - Reyes', baseEmployeeIds: ['a'] }
    render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor([move('s3', 'a', []), unresolved])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Apply…' }))
    const blocked = await screen.findByTestId('apply-blocked')
    expect(blocked.textContent).toMatch(/stale/)
    expect(blocked.textContent).toMatch(/not in the app yet/)
    expect(await dialogBtn('Apply')).toHaveProperty('disabled', true)
    expect(applyActions.previewApply).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('exports in Proposed', () => {
  const rollup = Promise.resolve({
    ok: true as const, stores: pageData().stores.map((c) => rollStub(c.store.detachmentId)),
    dq: [], noWindowIds: [], shiftCounts: {}, phonesUnavailable: false, storeGroups: null,
  })
  const openExports = () => fireEvent.keyDown(screen.getByRole('button', { name: 'Export' }), { key: 'Enter' })
  const disabled = (name: string) => screen.getByRole('menuitem', { name }).getAttribute('aria-disabled')

  // The Stores CSV and the PDF carry today's real cover: offered over a draft, they would be read as the proposal.
  it('turns the Stores CSV and the PDF off, and leaves them on in Current', async () => {
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={pageData()} proposalEditor={selectedEditor()} rollup={rollup} />)
    })
    openExports()
    expect(disabled('Stores CSV')).toBe('true')
    expect(disabled('PDF')).toBe('true')
    expect(screen.getByText('Switch to Current to export')).toBeTruthy()
    expect(disabled('SA totals CSV')).toBeNull()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    fireEvent.click(toggle('Current'))
    openExports()
    expect(disabled('Stores CSV')).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'PDF' }).getAttribute('href')).toContain('/store-shifts/pdf?view=territories')
  })
})
