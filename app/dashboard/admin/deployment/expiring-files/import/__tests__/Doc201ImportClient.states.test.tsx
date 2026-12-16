import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const parseDoc201Import = vi.fn()
const commitDoc201Import = vi.fn()
const discardDoc201Import = vi.fn()
vi.mock('../actions', () => ({
  parseDoc201Import: (...a: unknown[]) => parseDoc201Import(...a),
  commitDoc201Import: (...a: unknown[]) => commitDoc201Import(...a),
  discardDoc201Import: (...a: unknown[]) => discardDoc201Import(...a),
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

const BASE: Doc201UnfinishedImport = {
  importId: 'batch-1',
  sourceFilename: 'Masterlist 2026-10-20.xls',
  fileDate: '2026-10-20',
  startedAt: '2026-10-28T01:30:00.000Z',
  unfinishedSince: '2026-10-28T01:30:00.000Z',
  recordsCreated: 12,
  recordsUpdated: 345,
}
const SAVING: Doc201UnfinishedImport = { ...BASE, state: 'saving', savingSince: '2026-10-30T04:00:00.000Z' }
const SUPERSEDED: Doc201UnfinishedImport = {
  ...BASE, state: 'superseded', supersededBy: { sourceFilename: 'Masterlist 2026-10-27.xls', fileDate: '2026-10-27' },
}

const stats = {
  rowsRead: 400, matchedByCode: 390, matchedByName: 5, skippedTerminal: 0, unmatched: 0, unmatchedRows: [],
  recordsCreated: 12, recordsUpdated: 345, licensesCreated: 0, licensesUpdated: 0,
  renewed: 3, newlyExpired: 1, wentBlank: 0, totalExpiredActiveScope: 7, renewalConflicts: 0,
}
const preview = {
  importId: 'new-1', stats, fileDate: '2026-10-30', sourceFilename: 'new.xls', renewalConflicts: [], datesMovedEarlier: [],
  absentOptionalColumns: [], ignoredDateColumns: [], fileDateConflict: null, inferredAsOf: null, asOfStaleness: null,
}
const BLOCK = 'An earlier import (old.xls) stopped halfway. Finish it first (the Finish import button on this page), then upload this file again.'

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  commitDoc201Import.mockResolvedValue({ ok: true, stats, renewalConflicts: [], datesMovedEarlier: [] })
  discardDoc201Import.mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('Doc201ImportClient — saving rows', () => {
  it('shows the saving line with the claim time and no Finish or Discard button', () => {
    render(<Doc201ImportClient unfinished={[SAVING]} />)
    expect(screen.getByRole('heading', { name: 'An import is still saving' })).toBeInTheDocument()
    const region = screen.getByRole('region', { name: 'Unfinished imports' })
    expect(region).toHaveTextContent('Still saving — started Oct 30, 2026, 12:00 PM. Reload in a few minutes.')
    expect(screen.queryByRole('button', { name: /Finish import|Finishing/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull()
    // the replay explainer is only for rows that can be finished
    expect(region).not.toHaveTextContent('Finishing replays')
  })

  it('a first attempt that has claimed but not staged a plan shows no counters, only that it is preparing', () => {
    render(<Doc201ImportClient unfinished={[{ ...SAVING, recordsCreated: 0, recordsUpdated: 0 }]} />)
    const region = screen.getByRole('region', { name: 'Unfinished imports' })
    expect(region).toHaveTextContent('still preparing')
    expect(region).not.toHaveTextContent('0 to create')
    expect(region).toHaveTextContent('Still saving — started')
  })

  it('a stopped row beside a saving one keeps its Finish button and the replay copy', () => {
    render(<Doc201ImportClient unfinished={[SAVING, { ...BASE, importId: 'batch-2', state: 'stopped' }]} />)
    expect(screen.getAllByRole('button', { name: 'Finish import' })).toHaveLength(1)
    expect(screen.getByText('Part of it may already be saved. Finishing replays the saved changes; anything changed since then is left as it is, and nothing is counted twice.')).toBeInTheDocument()
  })

  it('a Finish refused because another commit is saving refreshes the list', async () => {
    commitDoc201Import.mockResolvedValueOnce({ error: 'This import is still saving (started Oct 30, 2026, 12:00 PM). Wait a few minutes, then reload the page.', unfinishedBlock: true })
    render(<Doc201ImportClient unfinished={[{ ...BASE, state: 'stopped' }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Finish import' }))
    expect(await screen.findByText(/This import is still saving/)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('Doc201ImportClient — superseded rows', () => {
  it('names the newer import, offers Discard and no Finish', () => {
    render(<Doc201ImportClient unfinished={[SUPERSEDED]} />)
    const region = screen.getByRole('region', { name: 'Unfinished imports' })
    expect(region).toHaveTextContent('A newer import (Masterlist 2026-10-27.xls, as of Oct 27, 2026) was saved after this one stopped, so this one is out of date.')
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Finish import/ })).toBeNull()
  })

  it('Discard asks first (ConfirmActionDialog), calls the action only on confirm, then refreshes', async () => {
    const d = deferred<unknown>()
    discardDoc201Import.mockReturnValueOnce(d.promise)
    render(<Doc201ImportClient unfinished={[SUPERSEDED]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Discard this out-of-date import?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(discardDoc201Import).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Discard'))
    expect(discardDoc201Import).toHaveBeenCalledWith({ importId: 'batch-1' })
    d.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('cancelling the dialog does nothing', async () => {
    render(<Doc201ImportClient unfinished={[SUPERSEDED]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    expect(discardDoc201Import).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a server refusal shows on the row and closes the dialog', async () => {
    discardDoc201Import.mockResolvedValueOnce({ error: 'This import changed while you were discarding it. Reload the page.' })
    render(<Doc201ImportClient unfinished={[SUPERSEDED]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await dialog()
    fireEvent.click(await dialogBtn('Discard'))
    expect(await screen.findByText('This import changed while you were discarding it. Reload the page.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected call shows fixed text (never the exception), a breadcrumb and one refresh', async () => {
    discardDoc201Import.mockRejectedValueOnce(new Error('fetch failed: secret internal detail'))
    render(<Doc201ImportClient unfinished={[SUPERSEDED]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await dialog()
    fireEvent.click(await dialogBtn('Discard'))
    expect(await screen.findByText('Discard failed — check your connection and try again. It may already have been discarded.')).toBeInTheDocument()
    expect(screen.queryByText(/secret internal detail/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201-import:discard')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast is shown, the fixed failure text stays', async () => {
    ping.setReachable(false)
    discardDoc201Import.mockRejectedValueOnce(new Error('fetch failed: secret internal detail'))
    render(<Doc201ImportClient unfinished={[SUPERSEDED]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await dialog()
    fireEvent.click(await dialogBtn('Discard'))
    expect(await screen.findByText('Discard failed — check your connection and try again. It may already have been discarded.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Discard failed — check your connection and try again. It may already have been discarded.')).toBeInTheDocument()
  })
})

describe('Doc201ImportClient — guard refusals refresh the page', () => {
  it('upload refused by the unfinished-import guard sets the error and refreshes once', async () => {
    parseDoc201Import.mockResolvedValueOnce({ error: BLOCK, unfinishedBlock: true })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    expect(await screen.findByText(BLOCK)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('an upload error without the flag does not refresh', async () => {
    parseDoc201Import.mockResolvedValueOnce({ error: 'No file uploaded.' })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    expect(await screen.findByText('No file uploaded.')).toBeInTheDocument()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Confirm refused by the guard sets the error and refreshes once', async () => {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview })
    commitDoc201Import.mockResolvedValueOnce({ error: BLOCK, unfinishedBlock: true })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm import' }))
    expect(await screen.findByText(BLOCK)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('Doc201ImportClient — done view', () => {
  it('says how many records were left alone because they changed after the import started', async () => {
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, skippedChangedSinceStaged: 3 }, renewalConflicts: [], datesMovedEarlier: [] })
    render(<Doc201ImportClient unfinished={[{ ...BASE, state: 'stopped' }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Finish import' }))
    expect(await screen.findByText('3 records were left as they are because they changed after this import started.')).toBeInTheDocument()
  })

  // Failure caught: Finish import on a plan staged before the ninth document replays a seven-key perType map; the breakdown read
  // perType.training_sbr.created and the screen threw right after the commit had succeeded.
  it('shows the breakdown for a plan staged with the older seven-key per-type map', async () => {
    const zero = { created: 0, updated: 0, expiredIncoming: 0 }
    const sevenKeys = {
      neuro_psych: zero, drug_test: zero, nbi_clearance: zero, barangay_clearance: zero, police_clearance: zero, medical_cert: zero, chest_xray: zero,
    }
    commitDoc201Import.mockResolvedValueOnce({ ok: true, stats: { ...stats, perType: sevenKeys }, renewalConflicts: [], datesMovedEarlier: [] })
    render(<Doc201ImportClient unfinished={[{ ...BASE, state: 'stopped' }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Finish import' }))
    expect(await screen.findByText(/Import committed/)).toBeInTheDocument()
    expect(screen.getByText('Breakdown by document type')).toBeInTheDocument()
  })

  it('stays silent when nothing was skipped', async () => {
    render(<Doc201ImportClient unfinished={[{ ...BASE, state: 'stopped' }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Finish import' }))
    await screen.findByText(/Import committed/)
    expect(screen.queryByText(/left as they are because/)).toBeNull()
  })
})

describe('Doc201ImportClient — future filename date', () => {
  async function uploadWith(p: object) {
    parseDoc201Import.mockResolvedValueOnce({ ok: true, preview: { ...preview, ...p } })
    render(<Doc201ImportClient unfinished={[]} />)
    fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
    await screen.findByRole('heading', { name: 'Preview import' })
    // The upload transition can still be pending when the preview heading first renders; the button reads "Re-dating…" until it settles.
    await screen.findByRole('button', { name: 'Change as-of date' })
  }

  it('says the future filename date was not used and points at the as-of date', async () => {
    await uploadWith({ fileDate: null, sourceFilename: 'list_20261211.xls', ignoredFutureFileDate: '2026-12-11' })
    expect(screen.getByText(/The date in the file name \(Dec 11, 2026\) is in the future, so it was\s+not used/)).toBeInTheDocument()
    expect(screen.getByText(/set it with .Change as-of date. above, or cancel and re-upload with the date in the\s+file name corrected/)).toBeInTheDocument()
    expect(screen.queryByText(/has no YYYYMMDD date/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Change as-of date' })).toBeInTheDocument()
  })

  it('keeps the plain no-date wording when the filename simply has no date', async () => {
    await uploadWith({ fileDate: null, sourceFilename: 'list.xls', ignoredFutureFileDate: null })
    expect(screen.getByText(/has no YYYYMMDD date/)).toBeInTheDocument()
    expect(screen.getByText(/Set the as-of date with .Change as-of date. above, or cancel and re-upload under the original filename/)).toBeInTheDocument()
    expect(screen.queryByText(/is in the future/)).toBeNull()
    expect(screen.queryByText(/not a real calendar day/)).toBeNull()
  })

  it('says an impossible calendar day is not real, points at the as-of date and gives no re-upload advice', async () => {
    await uploadWith({ fileDate: null, sourceFilename: 'list_20260931.xls', ignoredFutureFileDate: null, invalidFileDate: '2026-09-31' })
    expect(screen.getByText(/The date in the file name \(2026-09-31\) is not a real calendar day/)).toBeInTheDocument()
    expect(screen.getByText(/set the as-of date above/)).toBeInTheDocument()
    expect(screen.queryByText(/re-upload/)).toBeNull()
    expect(screen.queryByText(/has no YYYYMMDD date/)).toBeNull()
    expect(screen.queryByText(/is in the future/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Change as-of date' })).toBeInTheDocument()
  })
})
