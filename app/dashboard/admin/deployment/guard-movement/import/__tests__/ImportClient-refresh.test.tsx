// commitMovementImport no longer revalidates (one render per click), so
// ImportClient owns the only repaint: exactly one router.refresh() per Import
// click — including when a later batch REJECTS after earlier batches were
// already saved server-side.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))

const toast = vi.hoisted(() => ({
  success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn(),
}))
vi.mock('sonner', () => ({ toast }))

const actions = vi.hoisted(() => ({
  previewMovementImport: vi.fn(),
  commitMovementImport: vi.fn(),
}))
vi.mock('../actions', () => actions)
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))

import ImportClient, { COMMIT_BATCH_SIZE } from '../ImportClient'
import type { PreviewRow, CommitRow } from '../actions'

function previewRow(rowNum: number): PreviewRow {
  return {
    rowNum, section: 'out', statusRaw: 'SL', movementType: 'on_sick_leave', movementLabel: 'Sick Leave',
    sheetName: `Guard ${rowNum}`, sheetDetachment: 'Det', guardId: `guard-${rowNum}`, guardCode: `G${rowNum}`,
    guardName: `Guard ${rowNum}`, currentStatus: 'on_duty', detachmentId: 'det-1', detachmentName: 'Det 1',
    effectiveDate: '2026-10-01', expectedReturn: '2026-10-05', reason: '', remarks: '',
    matchKind: 'code', issues: [], importable: true, suggestedGuard: null,
  }
}

const okResult = (rows: CommitRow[]) => ({
  ok: true,
  results: rows.map((r) => ({ rowNum: r.rowNum, ok: true })),
  imported: rows.length,
  failed: 0,
})

async function previewAndOpenImport() {
  actions.previewMovementImport.mockResolvedValue({
    ok: true,
    rows: Array.from({ length: COMMIT_BATCH_SIZE + 1 }, (_, i) => previewRow(i + 1)),
    skippedLines: 0,
  })
  render(<ImportClient />)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'pasted sheet' } })
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  const importBtn = await screen.findByRole('button', { name: `Import ${COMMIT_BATCH_SIZE + 1} selected` })
  return importBtn as HTMLButtonElement
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  refresh.mockReset()
  for (const f of Object.values(toast)) f.mockReset()
  for (const f of Object.values(actions)) f.mockReset()
})
afterEach(() => { cleanup(); resetSafeRefresh() })

describe('ImportClient — one router.refresh() per Import click', () => {
  it('refreshes once after every batch resolves', async () => {
    actions.commitMovementImport.mockImplementation(async (rows: CommitRow[]) => okResult(rows))
    const importBtn = await previewAndOpenImport()
    fireEvent.click(importBtn)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(actions.commitMovementImport.mock.calls.map((c) => c[0].length)).toEqual([COMMIT_BATCH_SIZE, 1])
    expect(toast.success).toHaveBeenCalledWith(`Imported ${COMMIT_BATCH_SIZE + 1} movements.`)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('still refreshes once, and says so, when a later batch rejects after earlier batches saved', async () => {
    actions.commitMovementImport
      .mockImplementationOnce(async (rows: CommitRow[]) => okResult(rows))
      .mockRejectedValueOnce(new Error('network down'))
    const importBtn = await previewAndOpenImport()
    fireEvent.click(importBtn)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(actions.commitMovementImport.mock.calls.map((c) => c[0].length)).toEqual([COMMIT_BATCH_SIZE, 1])
    expect(toast.error).toHaveBeenCalledWith(
      'Import stopped part-way — check your connection and try again. Rows marked imported are saved; re-check the rest.',
    )
    // The batch that completed before the rejection is still summarised.
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(toast.warning).toHaveBeenCalledWith(`${COMMIT_BATCH_SIZE} imported, 0 failed.`)
    expect(toast.success).not.toHaveBeenCalled()
    // The transition settles after the refresh; once the button is back, the
    // selection bookkeeping has run and no second refresh slipped in.
    await waitFor(() => expect((screen.getByRole('button', { name: /^Import \d+ selected$/ }) as HTMLButtonElement).disabled).toBe(false))
    expect(refresh).toHaveBeenCalledTimes(1)
    // Only the batch that never completed stays selected for a retry.
    expect(screen.getByRole('button', { name: 'Import 1 selected' })).toBeTruthy()
  })
})

describe('ImportClient — summary when a batch rejects', () => {
  it('keeps the failed count of the completed batches (N imported, M failed) alongside the stop message', async () => {
    actions.commitMovementImport
      .mockImplementationOnce(async (rows: CommitRow[]) => ({
        ok: false,
        results: rows.map((r, i) => (i === 0 ? { rowNum: r.rowNum, ok: false, error: 'dup' } : { rowNum: r.rowNum, ok: true })),
        imported: rows.length - 1,
        failed: 1,
      }))
      .mockRejectedValueOnce(new Error('network down'))
    const importBtn = await previewAndOpenImport()
    fireEvent.click(importBtn)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.warning).toHaveBeenCalledWith(`${COMMIT_BATCH_SIZE - 1} imported, 1 failed.`)
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('first batch rejects: stop message and one refresh, no empty "0 imported, 0 failed" summary', async () => {
    actions.commitMovementImport.mockRejectedValueOnce(new Error('network down'))
    const importBtn = await previewAndOpenImport()
    fireEvent.click(importBtn)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: /^Import \d+ selected$/ }) as HTMLButtonElement).disabled).toBe(false))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('first batch rejects with the server unreachable: no router.refresh, the connection toast is shown, the stop message stays and the button comes back', async () => {
    ping.setReachable(false)
    actions.commitMovementImport.mockRejectedValueOnce(new Error('network down'))
    const importBtn = await previewAndOpenImport()
    fireEvent.click(importBtn)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    expect(toast.error).toHaveBeenCalledWith(
      'Import stopped part-way — check your connection and try again. Rows marked imported are saved; re-check the rest.',
    )
    await waitFor(() => expect((screen.getByRole('button', { name: /^Import \d+ selected$/ }) as HTMLButtonElement).disabled).toBe(false))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
