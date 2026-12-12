import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, clickWhenEnabled } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const commitDoc201Import = vi.fn()
vi.mock('../actions', () => ({
  parseDoc201Import: vi.fn(),
  commitDoc201Import: (...a: unknown[]) => commitDoc201Import(...a),
  setDoc201PreviewAsOfDate: vi.fn(),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
}))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import Doc201ImportClient from '../Doc201ImportClient'
import type { Doc201UnfinishedImport } from '../unfinished'

const ITEM: Doc201UnfinishedImport = {
  importId: 'batch-1',
  sourceFilename: 'Masterlist 2026-10-27.xls',
  fileDate: '2026-10-27',
  startedAt: '2026-10-29T01:30:00.000Z',
  unfinishedSince: '2026-10-29T01:30:00.000Z',
  recordsCreated: 12,
  recordsUpdated: 345,
}

const stats = {
  rowsRead: 400, matchedByCode: 390, matchedByName: 5, skippedTerminal: 0, unmatched: 0, unmatchedRows: [],
  recordsCreated: 12, recordsUpdated: 345, licensesCreated: 0, licensesUpdated: 0,
  renewed: 3, newlyExpired: 1, wentBlank: 0, totalExpiredActiveScope: 7, renewalConflicts: 0,
}

const finishBtn = () => screen.getByRole('button', { name: /^(Finish import|Finishing…)$/ })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  commitDoc201Import.mockResolvedValue({ ok: true, stats, renewalConflicts: [], datesMovedEarlier: [] })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('Doc201ImportClient unfinished imports', () => {
  it('shows the notice with the batch info above the upload form', () => {
    render(<Doc201ImportClient unfinished={[ITEM]} />)
    expect(screen.getByRole('heading', { name: 'An import didn’t finish' })).toBeInTheDocument()
    expect(screen.getByText('Part of it may already be saved. Finishing replays the saved changes; anything changed since then is left as it is, and nothing is counted twice.')).toBeInTheDocument()
    const region = screen.getByRole('region', { name: 'Unfinished imports' })
    expect(region).toHaveTextContent('Masterlist 2026-10-27.xls')
    expect(region).toHaveTextContent('as of Oct 27, 2026')
    expect(region).toHaveTextContent('started Oct 29, 2026, 9:30 AM')
    expect(region).toHaveTextContent('12 to create, 345 to update')
    const form = screen.getByRole('button', { name: 'Preview import' })
    expect(region.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the age label on stopped and superseded rows, not on a saving row', () => {
    const age = '3 hours ago'
    const stopped = { ...ITEM, importId: 's1', sourceFilename: 'stopped.xls', state: 'stopped' as const, ageLabel: age }
    const superseded = {
      ...ITEM, importId: 's2', sourceFilename: 'old.xls', state: 'superseded' as const, ageLabel: '1 day ago',
      supersededBy: { sourceFilename: 'new.xls', fileDate: '2026-10-28' },
    }
    const saving = {
      ...ITEM, importId: 's3', sourceFilename: 'saving.xls', state: 'saving' as const, savingSince: '2026-10-30T04:00:00.000Z',
      ageLabel: '2 minutes ago',
    }
    render(<Doc201ImportClient unfinished={[stopped, superseded, saving]} />)
    const items = screen.getAllByRole('listitem')
    // One start time per row: the existing "started <created_at>" text, with the age appended.
    expect(items[0]).toHaveTextContent('started Oct 29, 2026, 9:30 AM · 3 hours ago · 12 to create')
    expect(items[1]).toHaveTextContent('started Oct 29, 2026, 9:30 AM · 1 day ago · 12 to create')
    expect(items[0]).not.toHaveTextContent('Unfinished —')
    expect(items[2]).not.toHaveTextContent('2 minutes ago')
    expect(items[2]).toHaveTextContent('Still saving')
  })

  it('shows no age line when the page supplied none', () => {
    render(<Doc201ImportClient unfinished={[ITEM]} />)
    expect(screen.getByRole('region', { name: 'Unfinished imports' })).not.toHaveTextContent(/ago/)
  })

  it('renders no notice when nothing is unfinished', () => {
    render(<Doc201ImportClient unfinished={[]} />)
    expect(screen.queryByText('An import didn’t finish')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Finish import' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Preview import' })).toBeInTheDocument()
  })

  it('Finish commits that batch, disables while pending, then shows the done view with NO client refresh (commitDoc201Import revalidates)', async () => {
    const d = deferred<unknown>()
    commitDoc201Import.mockReturnValueOnce(d.promise)
    render(<Doc201ImportClient unfinished={[ITEM]} />)
    fireEvent.click(finishBtn())
    expect(commitDoc201Import).toHaveBeenCalledWith({ importId: 'batch-1' })
    await waitFor(() => expect(finishBtn()).toBeDisabled())
    expect(finishBtn()).toHaveTextContent('Finishing…')
    d.resolve({ ok: true, stats, renewalConflicts: [], datesMovedEarlier: [] })
    await waitFor(() => expect(screen.getByText(/Import committed — 12 records created, 345 updated/)).toBeInTheDocument())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByText('An import didn’t finish')).toBeNull()
  })

  it('shows a server error inline on that row and Finish can be clicked again', async () => {
    commitDoc201Import.mockResolvedValueOnce({ error: 'Records written but finalizing the batch failed — contact an admin.' })
    render(<Doc201ImportClient unfinished={[ITEM]} />)
    fireEvent.click(finishBtn())
    expect(await screen.findByText('Records written but finalizing the batch failed — contact an admin.')).toBeInTheDocument()
    expect(screen.getByText('An import didn’t finish')).toBeInTheDocument()
    await clickWhenEnabled(() => finishBtn())
    await waitFor(() => expect(commitDoc201Import).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByText(/Import committed/)).toBeInTheDocument())
  })

  it('prefers the throttle message over the error code', async () => {
    commitDoc201Import.mockResolvedValueOnce({ error: 'rate_limited', message: 'Too many requests — wait a moment.' })
    render(<Doc201ImportClient unfinished={[ITEM]} />)
    fireEvent.click(finishBtn())
    expect(await screen.findByText('Too many requests — wait a moment.')).toBeInTheDocument()
  })

  it('a rejected call shows fixed retry text (never the exception), a breadcrumb and one refresh', async () => {
    commitDoc201Import.mockRejectedValueOnce(new Error('fetch failed: secret internal detail'))
    render(<Doc201ImportClient unfinished={[ITEM]} />)
    fireEvent.click(finishBtn())
    expect(await screen.findByText('Finish failed — check your connection and try again. It may already have finished.')).toBeInTheDocument()
    expect(screen.queryByText(/secret internal detail/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201-import:finish')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(finishBtn()).toBeEnabled())
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast is shown, the fixed failure text stays', async () => {
    ping.setReachable(false)
    commitDoc201Import.mockRejectedValueOnce(new Error('fetch failed: secret internal detail'))
    render(<Doc201ImportClient unfinished={[ITEM]} />)
    fireEvent.click(finishBtn())
    expect(await screen.findByText('Finish failed — check your connection and try again. It may already have finished.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Finish failed — check your connection and try again. It may already have finished.')).toBeInTheDocument()
    await waitFor(() => expect(finishBtn()).toBeEnabled())
  })
})
