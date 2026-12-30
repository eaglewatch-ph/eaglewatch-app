// components/store-shifts/__tests__/WindowCoverageNote.undo.test.tsx
// REAL BackfillWindowsDialog (own file: vi.mock hoists file-wide, so a describe cannot un-stub it).
// Proves the dialog is mounted outside the problem-set condition, so a full fill — whose refresh
// empties coverage + sites and hides the note — does not unmount it and lose its Undo token.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { backfill, undo, refresh, toastApi } = vi.hoisted(() => ({
  backfill: vi.fn(),
  undo: vi.fn(),
  refresh: vi.fn(),
  toastApi: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', () => ({ toast: toastApi }))
vi.mock('@/app/dashboard/admin/master-lists/stores/backfill-window-actions', () => ({
  backfillDutyWindows: backfill,
  undoBackfillDutyWindows: undo,
}))

import WindowCoverageNote from '../WindowCoverageNote'
import BackfillWindowsDialog from '@/components/reports/BackfillWindowsDialog'
import type { WindowCoverage } from '@/lib/store-shifts/window-coverage'
import type { ShiftConfidence } from '@/lib/store-shifts/evidence-strength'

beforeEach(() => vi.clearAllMocks())

const conf = (): ShiftConfidence => ({ starts: 20, startShare: 0.9, ends: 0, endShare: null, lastDate: '2026-10-04', endBasis: 'rate', tier: 'strong', lateShare: 0, weekendStartHour: null })
const SITE = (id: string) => ({
  detId: id, store: `Store ${id}`, region: 'NCR',
  suggestion: { detId: id, missing: { day: true, night: false }, day: { start: '10:00', end: '22:00' }, night: null, evidence: { day: conf() }, strength: 'strong' as const },
})
const covOf = (ids: string[]): WindowCoverage => {
  const fillable = new Set(ids)
  return { total: 10, fullyCovered: 10 - ids.length, fillable, manual: new Set(), unauthorized: new Set(), problem: new Set(ids) }
}
const noop = () => {}

async function openReviewApply() {
  await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
  await userEvent.click(screen.getByRole('button', { name: /Review/ }))
  await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
}

describe('WindowCoverageNote — Undo lifetime', () => {
  it('keeps the persistent Undo ("Undo fill of 2 stores") after a full fill empties coverage + sites, and undoes with its own token', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, undo: { token: 't1', label: 'Undo fill of 2 stores' } })
    undo.mockResolvedValue({ ok: true, applied: 2, skipped: 0 })
    const props = { isToday: true, canEdit: true, canFill: true, dayOnly: true, clientKey: 'ps' as const, onShowStores: noop }
    const { rerender } = render(<WindowCoverageNote {...props} coverage={covOf(['a'])} sites={[SITE('a')]} />)
    expect(screen.getByRole('note')).toBeTruthy()
    await openReviewApply()
    expect(backfill).toHaveBeenCalledTimes(1)

    // what router.refresh() after a full fill produces: nothing left to fill
    rerender(<WindowCoverageNote {...props} coverage={covOf([])} sites={[]} />)
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.queryByText(/Scheduled fully covers/)).toBeNull()
    expect(await screen.findByRole('button', { name: 'Undo fill of 2 stores' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Undo fill of 2 stores' }))
    expect(undo).toHaveBeenCalledWith({ token: 't1' })
  })

  it('after a full fill unmounts the Fill trigger, focus moves to the persistent Undo button (not <body>)', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, undo: { token: 't1', label: 'Undo fill of 2 stores' } })
    const props = { isToday: true, canEdit: true, canFill: true, dayOnly: true, clientKey: 'ps' as const, onShowStores: noop }
    const { rerender } = render(<WindowCoverageNote {...props} coverage={covOf(['a'])} sites={[SITE('a')]} />)
    await openReviewApply()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // the dialog hands focus back to the trigger from a setTimeout(0) queued by Radix's unmount cleanup, i.e. AFTER the dialog is gone
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fill shift times' })))
    rerender(<WindowCoverageNote {...props} coverage={covOf([])} sites={[]} />)
    expect(screen.queryByRole('button', { name: 'Fill shift times' })).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Undo fill of 2 stores' })))
  })

  it('focus is NOT stolen when it was elsewhere as the trigger unmounts', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, undo: { token: 't1', label: 'Undo fill of 2 stores' } })
    const props = { isToday: true, canEdit: true, canFill: true, dayOnly: true, clientKey: 'ps' as const, onShowStores: noop }
    const { rerender } = render(<><input aria-label="elsewhere" /><WindowCoverageNote {...props} coverage={covOf(['a'])} sites={[SITE('a')]} /></>)
    await openReviewApply()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // let the dialog's own focus hand-back (a setTimeout(0) after it unmounts) land first, or it would steal focus from 'elsewhere'
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fill shift times' })))
    screen.getByLabelText('elsewhere').focus()
    rerender(<><input aria-label="elsewhere" /><WindowCoverageNote {...props} coverage={covOf([])} sites={[]} /></>)
    expect(document.activeElement).toBe(screen.getByLabelText('elsewhere'))
  })

  it('two instances (note + DQ-group dialog) each undo with their own token', async () => {
    backfill.mockResolvedValueOnce({ ok: true, applied: 1, skipped: 0, undo: { token: 'tok-A' } })
    backfill.mockResolvedValueOnce({ ok: true, applied: 1, skipped: 0, undo: { token: 'tok-B' } })
    undo.mockResolvedValue({ ok: true, applied: 1, skipped: 0 })
    const Parent = () => (
      <>
        <section aria-label="note"><WindowCoverageNote isToday canEdit canFill dayOnly clientKey="ps" onShowStores={noop} coverage={covOf(['a'])} sites={[SITE('a')]} /></section>
        <section aria-label="group"><BackfillWindowsDialog sites={[SITE('b')]} dayOnly triggerLabel="Fill group" /></section>
      </>
    )
    const { rerender } = render(<Parent />)
    await openReviewApply()                       // instance 1: the note's dialog -> tok-A
    await userEvent.click(screen.getByRole('button', { name: 'Fill group' }))
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))   // instance 2 -> tok-B
    expect(backfill).toHaveBeenCalledTimes(2)
    rerender(<Parent />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo fill of 1 store' })).toHaveLength(2))
    const undos = screen.getAllByRole('button', { name: 'Undo fill of 1 store' })
    await userEvent.click(undos[0])
    expect(undo).toHaveBeenLastCalledWith({ token: 'tok-A' })
    // instance A's undo clears its own token once its transition settles; only B's button is left
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo fill of 1 store' })).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Undo fill of 1 store' }))
    expect(undo).toHaveBeenLastCalledWith({ token: 'tok-B' })
  })
})
