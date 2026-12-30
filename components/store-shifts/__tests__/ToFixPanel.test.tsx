// The "To fix" panel's own contract: bulk fill follows the panel's filters, the Undo outlives the list, and a viewer
// without edit rights gets no buttons. The per-client wiring is covered by the client tests beside this file.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { backfill, undo } = vi.hoisted(() => ({ backfill: vi.fn(), undo: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/app/dashboard/admin/master-lists/stores/backfill-window-actions', () => ({
  backfillDutyWindows: backfill, undoBackfillDutyWindows: undo,
}))
vi.mock('@/app/dashboard/admin/master-lists/stores/dq-fix-actions', () => ({ notifySaAboutDqBulk: vi.fn() }))

import ToFixPanel from '../ToFixPanel'
import type { BackfillSuggestion, DqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import type { DqItem } from '@/lib/store-shifts/manpower-rollup'

beforeEach(() => vi.clearAllMocks())

const item = (detId: string, sa: string): DqItem => ({
  detId, store: `Store ${detId}`, region: 'NCR', shift: 'day', kind: 'idof_no_window', detail: 'No day shift times saved',
  saRefs: [{ name: sa, employeeId: null }],
})
const DQ = [item('one', 'Sample, Ana'), item('two', 'Example, Ben')]
const sg = (detId: string): BackfillSuggestion => ({
  detId, missing: { day: true, night: false }, day: { start: '10:00', end: '22:00' }, night: null,
  evidence: { day: { starts: 20, startShare: 0.7, ends: 0, endShare: null, lastDate: '2026-10-04', endBasis: 'rate', tier: 'strong', lateShare: 0, weekendStartHour: null } },
  strength: 'strong',
})
const CTX: DqFixContext = { fixes: {}, driftingStores: {}, today: '2026-10-06', backfill: { one: sg('one'), two: sg('two') } }

function ui(dq: DqItem[], ctx: DqFixContext | null, canEdit = true) {
  return (
    <ToFixPanel
      dq={dq} fixContext={ctx} dayOnly clientKey="ps" scheduledHours={12} authorizedHours={36}
      canEditMasterLists={canEdit} canEditClients={canEdit} canViewDetachments={false}
      manpowerHref="/manpower" manhourHref={() => '/mhd'} renderSa={(refs) => refs.map((r) => r.name).join(', ')}
    />
  )
}

describe('ToFixPanel', () => {
  it('with an SA filter, "Review and fill" sends only that SA\'s stores', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    render(ui(DQ, CTX))
    expect(screen.getByRole('heading', { name: 'To fix: 2 stores' })).toBeTruthy()
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'To fix: filter by SA' }), 'Sample, Ana')
    expect(screen.getByRole('heading', { name: 'To fix: 1 store' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Review and fill' }))
    await userEvent.click(screen.getByRole('button', { name: 'Review' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: true, items: [{ detId: 'one', dsStart: '10:00', dsEnd: '22:00' }] })
  })

  it.each([['Sample, Ana', 'Sample, Ana'], ['none', '']])('an SA filter (%s) that a refresh leaves without stores falls back to all SAs', async (value, name) => {
    const gone: DqItem = { ...item('one', name), saRefs: name ? [{ name, employeeId: null }] : [] }
    const { rerender } = render(ui([gone, DQ[1]], CTX))
    const select = screen.getByRole('combobox', { name: 'To fix: filter by SA' }) as HTMLSelectElement
    await userEvent.selectOptions(select, value)
    rerender(ui([DQ[1]], CTX))
    expect(screen.getByRole('heading', { name: 'To fix: 1 store' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Store two' })).toBeTruthy()
    expect(select.value).toBe('all')
  })

  it('keeps the Undo after the fill empties the list, and says nothing is left', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [], undo: { token: 'tok-A' } })
    undo.mockResolvedValue({ ok: true, applied: 2, skipped: 0 })
    const { rerender } = render(ui(DQ, CTX))
    await userEvent.click(screen.getByRole('button', { name: 'Review and fill' }))
    await userEvent.click(screen.getByRole('button', { name: 'Review' }))
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
    rerender(ui([], null)) // the refresh once everything is filled
    expect(screen.getByText('Nothing to fix')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Undo fill of 2 stores' }))
    expect(undo).toHaveBeenCalledWith({ token: 'tok-A' })
  })

  it('shows on the row that the suggested time would mark starts late and that weekends differ', () => {
    const one = sg('one')
    one.evidence.day = { ...one.evidence.day!, lateShare: 0.14, weekendStartHour: 9 }
    render(ui([DQ[0]], { ...CTX, backfill: { one } }))
    expect(screen.getByText('would mark 14% of recent starts late · weekends usually start 09:00')).toBeTruthy()
  })

  it('says "No sign-in times", not "0% match", when no sound-off carries a time', () => {
    const one: BackfillSuggestion = { ...sg('one'), day: null, strength: 'mixed' }
    one.evidence.day = { ...one.evidence.day!, startShare: 0, lateShare: null, tier: 'mixed' }
    render(ui([DQ[0]], { ...CTX, backfill: { one } }))
    expect(screen.getByText('No sign-in times')).toBeTruthy()
    expect(screen.queryByText(/% match/)).toBeNull()
  })

  it('a viewer without edit rights sees the stores and no action buttons, and nothing once the list is empty', () => {
    const { rerender, container } = render(ui(DQ, null, false))
    expect(screen.getByRole('link', { name: 'Store one' })).toBeTruthy()
    expect(screen.queryAllByRole('button')).toEqual([])
    rerender(ui([], null, false))
    expect(container.textContent).toBe('')
  })
})
