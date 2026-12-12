import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

// The "Create as terminated historical site" stub form carries a City picker. This pins its
// wiring: it opens only on demand, lists the CITY options, adds to the "city" list, honours
// the perms / degraded flags, and the chosen city (or none) is what the stub action receives.

const { stub, resolve, add } = vi.hoisted(() => ({ stub: vi.fn(), resolve: vi.fn(), add: vi.fn() }))
vi.mock('../actions', () => ({ createTerminatedSiteStub: stub, resolveIdofSite: resolve }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: add, renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

import UnmatchedSites from '../UnmatchedSites'
import type { IdofImportPlan, UnmatchedItem } from '@/lib/idof-import/types'

const ITEMS: UnmatchedItem[] = [{ site: 'Old Mall Annex', lines: [4, 9], itemCount: 2, candidates: [], latestSheetDate: null }]
const cityOptions = [{ id: 'c1', label: 'Makati', count: 12 }, { id: 'c2', label: 'Taytay', count: 3 }]
const PLAN = { backfill: [], incomplete: [], enrich: [], disagree: [], unmatched: [], skipped: [], totals: { csvRows: 0, lineItems: 0 } } as IdofImportPlan

function renderSites(over: Partial<React.ComponentProps<typeof UnmatchedSites>> = {}) {
  const onReplanned = vi.fn()
  render(
    <UnmatchedSites runId="run-1" items={ITEMS} cityOptions={cityOptions} cityPerms={{ canAdd: false, canManage: false }}
      cityDegraded={false} onReplanned={onReplanned} {...over} />,
  )
  return { onReplanned }
}
const openStub = () => fireEvent.click(screen.getByRole('button', { name: 'Create as terminated historical site' }))
// The termination date is required (the create button stays disabled without it), so every create path types one.
const END = '2024-02-29'
const fillDate = () => fireEvent.change(screen.getByLabelText('Stub site termination date'), { target: { value: END } })
const createBtn = () => screen.getByRole('button', { name: 'Create “Old Mall Annex” (terminated)' })

beforeEach(() => { vi.clearAllMocks() })
afterEach(cleanup)

describe('UnmatchedSites — stub-site City picker', () => {
  it('the City picker appears only once the stub form is opened', () => {
    renderSites()
    expect(screen.queryByRole('button', { name: 'Stub site city' })).toBeNull()
    openStub()
    expect(screen.getByRole('button', { name: 'Stub site city' })).toBeInTheDocument()
  })

  it('lists the city options', () => {
    renderSites()
    openStub()
    fireEvent.click(screen.getByRole('button', { name: 'Stub site city' }))
    expect(screen.getAllByRole('option').map((o) => o.textContent ?? '').some((t) => t.includes('Taytay'))).toBe(true)
  })

  it('the picked city is what the stub action receives, and a successful create hands the new plan up', async () => {
    stub.mockResolvedValue({ ok: true, plan: PLAN })
    const { onReplanned } = renderSites()
    openStub()
    fireEvent.click(screen.getByRole('button', { name: 'Stub site city' }))
    fireEvent.click(screen.getByRole('option', { name: /Taytay/ }))
    fillDate()
    fireEvent.click(createBtn())
    await waitFor(() => expect(stub).toHaveBeenCalledWith({ runId: 'run-1', site: 'Old Mall Annex', area: 'NCR', city: 'Taytay', endDate: END }))
    await waitFor(() => expect(onReplanned).toHaveBeenCalledWith(PLAN))
  })

  it('with no city picked it sends an empty city (the action then falls back to "Unknown")', async () => {
    stub.mockResolvedValue({ ok: true, plan: PLAN })
    renderSites()
    openStub()
    fillDate()
    fireEvent.click(createBtn())
    await waitFor(() => expect(stub).toHaveBeenCalledWith({ runId: 'run-1', site: 'Old Mall Annex', area: 'NCR', city: '', endDate: END }))
  })

  it('a failed create shows the error and does not replan', async () => {
    stub.mockResolvedValue({ error: 'Could not create the site' })
    const { onReplanned } = renderSites()
    openStub()
    fillDate()
    fireEvent.click(createBtn())
    expect(await screen.findByText('Could not create the site')).toBeInTheDocument()
    expect(onReplanned).not.toHaveBeenCalled()
  })

  it('Add from this picker writes to the "city" list', async () => {
    add.mockResolvedValue({ ok: true, option: { id: 'n1', label: 'Cainta', count: 0 }, created: true, viaAlias: false })
    renderSites({ cityPerms: { canAdd: true, canManage: false } })
    openStub()
    fireEvent.click(screen.getByRole('button', { name: 'Stub site city' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Stub site city' }), { target: { value: 'Cainta' } })
    fireEvent.click(screen.getByRole('option', { name: /^Add “Cainta”/ }))
    await waitFor(() => expect(add).toHaveBeenCalledWith('city', 'Cainta'))
  })

  it('canManage shows Rename on the entries; canAdd alone does not', () => {
    renderSites({ cityPerms: { canAdd: true, canManage: true } })
    openStub()
    fireEvent.click(screen.getByRole('button', { name: 'Stub site city' }))
    expect(screen.getByRole('button', { name: 'Rename Makati' })).toBeInTheDocument()
    cleanup()
    renderSites({ cityPerms: { canAdd: true, canManage: false } })   // may add, may not manage
    openStub()
    fireEvent.click(screen.getByRole('button', { name: 'Stub site city' }))
    expect(screen.queryByRole('button', { name: 'Rename Makati' })).toBeNull()
  })

  it('a degraded city list says so', () => {
    renderSites({ cityDegraded: true })
    openStub()
    fireEvent.click(screen.getByRole('button', { name: 'Stub site city' }))
    expect(screen.getByText(/Couldn.t load the list/)).toBeInTheDocument()
  })

  it('shows "Empty." with no unmatched sites and no City picker', () => {
    renderSites({ items: [] })
    expect(screen.getByText('Empty.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stub site city' })).toBeNull()
  })
})

describe('UnmatchedSites — City label association (R-LABEL)', () => {
  const TWO: UnmatchedItem[] = [
    { site: 'Old Mall Annex', lines: [4], itemCount: 1, candidates: [], latestSheetDate: null },
    { site: 'Bay Depot', lines: [7], itemCount: 1, candidates: [], latestSheetDate: null },
  ]
  const toggle = (site: string) => {
    const idx = TWO.findIndex((t) => t.site === site)
    fireEvent.click(screen.getAllByRole('button', { name: 'Create as terminated historical site' })[idx])
  }
  const assertWired = () => {
    // Exactly one stub form is open, so exactly one City label / trigger exists.
    const label = screen.getByText('City', { selector: 'label' }) as HTMLLabelElement
    const trigger = screen.getByRole('button', { name: 'Stub site city' })
    expect(label.htmlFor).not.toBe('')
    expect(label.htmlFor).toBe(trigger.id)
    expect(label.control).toBe(trigger)
    expect(label.contains(trigger)).toBe(false)
    return trigger.id
  }

  it('each row has its own wired City label with a different id (rows opened one at a time)', () => {
    renderSites({ items: TWO })
    toggle('Old Mall Annex')
    const first = assertWired()
    toggle('Old Mall Annex') // close row 1
    expect(screen.queryByRole('button', { name: 'Stub site city' })).toBeNull()
    toggle('Bay Depot')
    const second = assertWired()
    expect(second).not.toBe(first)
  })
})
