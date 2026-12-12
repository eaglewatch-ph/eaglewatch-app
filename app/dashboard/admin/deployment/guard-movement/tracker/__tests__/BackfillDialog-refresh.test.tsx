// bulkBackfillMovements no longer revalidatePath(), so the dialog's router.refresh() is
// the ONLY repaint of the tracker worklist after "File missing records". Pin it:
// one refresh after every completed batch (a per-row error can follow a committed insert
// whose response was lost, so even all-rows-failed may have written), none when the action
// refuses before attempting any row, one when the call itself rejects.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
const actions = vi.hoisted(() => ({ bulkBackfillMovements: vi.fn() }))
vi.mock('../backfill-actions', () => actions)

import BackfillDialog from '../BackfillDialog'
import type { BackfillTarget } from '../backfill'

// awol_unverified does not require an end date, so a prefilled effective date is enough
// to enable the confirm button.
const base: Omit<BackfillTarget, 'guardId' | 'guardName' | 'guardCode'> = {
  detachmentId: 'd1',
  detachmentName: 'Alpha',
  movementType: 'awol_unverified',
  outSince: '2026-09-01',
  prefillEffectiveDate: '2026-09-01',
  prefillSource: 'status_audit',
}
const targets: BackfillTarget[] = [
  { ...base, guardId: 'g1', guardName: 'Dela Cruz, Juan', guardCode: 'G-1' },
  { ...base, guardId: 'g2', guardName: 'Reyes, Ana', guardCode: 'G-2' },
]

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  refresh.mockReset()
  for (const f of Object.values(toast)) f.mockReset()
  actions.bulkBackfillMovements.mockReset()
})
afterEach(() => { cleanup(); resetSafeRefresh() })

async function file() {
  render(<BackfillDialog targets={targets} onCancel={vi.fn()} onDone={vi.fn()} />)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /File 2 records/ }))
  })
  await screen.findByText('Filing complete')
}

describe('BackfillDialog — repaint after the bulk call', () => {
  it('all filed: calls the action with both filings and refreshes exactly once', async () => {
    actions.bulkBackfillMovements.mockResolvedValue({
      ok: true,
      results: [{ guardId: 'g1', ok: true }, { guardId: 'g2', ok: true }],
    })
    await file()
    expect(actions.bulkBackfillMovements).toHaveBeenCalledTimes(1)
    const filings = actions.bulkBackfillMovements.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(filings.map((f) => f.guardId)).toEqual(['g1', 'g2'])
    expect(filings[0]).toMatchObject({ movementType: 'awol_unverified', effectiveDate: '2026-09-01', detachmentId: 'd1' })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('partly filed: still refreshes once', async () => {
    actions.bulkBackfillMovements.mockResolvedValue({
      ok: true,
      results: [{ guardId: 'g1', ok: true }, { guardId: 'g2', ok: false, error: 'dup' }],
    })
    await file()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('every row failed (succeeded 0, failed N): an insert may have committed with a lost response — still one refresh', async () => {
    actions.bulkBackfillMovements.mockResolvedValue({
      ok: true,
      results: [{ guardId: 'g1', ok: false, error: 'x' }, { guardId: 'g2', ok: false, error: 'y' }],
    })
    await file()
    expect(refresh).toHaveBeenCalledTimes(1)
    // per-row returned errors keep their "First error:" label
    expect(screen.getByText('First error: x')).toBeTruthy()
  })

  it('top-level refusal { ok:false }: shows the error, no refresh (no row was attempted)', async () => {
    actions.bulkBackfillMovements.mockResolvedValue({ ok: false, error: 'Not allowed' })
    await file()
    expect(screen.getByText('Not allowed')).toBeTruthy()
    expect(screen.queryByText(/First error/)).toBeNull() // a whole-call message, not a per-row "first error"
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the call rejects: message shown and one refresh (some rows may have filed)', async () => {
    actions.bulkBackfillMovements.mockRejectedValue(new Error('network'))
    await file()
    expect(screen.getByText(/Backfill failed — check your connection and try again\. Some movements may already be filed\./)).toBeTruthy()
    // the family message stands on its own — no "First error:" prefix
    expect(screen.queryByText(/First error/)).toBeNull()
    expect(screen.getByText(/^Backfill failed — check your connection and try again\. Some movements may already be filed\.$/)).toBeTruthy() // anchored: nothing before it
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('the call rejects with the server unreachable: no router.refresh, the connection toast is shown, the fixed message stays', async () => {
    ping.setReachable(false)
    actions.bulkBackfillMovements.mockRejectedValue(new Error('network'))
    await file()
    expect(screen.getByText(/^Backfill failed — check your connection and try again\. Some movements may already be filed\.$/)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
