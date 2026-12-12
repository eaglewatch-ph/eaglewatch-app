import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../actions', () => ({ getImportFileUrl: vi.fn(), revertImport: vi.fn(), discardImport: vi.fn() }))
const safeRefresh = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh }))

const tabs = vi.hoisted(() => ({ openPendingTab: vi.fn(() => ({ show: vi.fn(), cancel: vi.fn() })), downloadSignedUrl: vi.fn(() => true) }))
vi.mock('@/lib/ui/new-tab-fallback', () => tabs)

import HistoryPanel from '../HistoryPanel'
import { getImportFileUrl, revertImport, discardImport } from '../actions'
import type { ImportHistoryRow } from '@/lib/mcdo-stores/import/history'

afterEach(cleanup)

const row = (o: Partial<ImportHistoryRow>): ImportHistoryRow => ({
  id: 'i1', sourceQuarter: 'Sep 2026', importedByName: 'Test Admin', status: 'committed',
  counts: { new: 1, changed: 2, closed: 0, reopened: 0, recoded: 0 }, hasFile: false,
  createdAt: '2026-09-01T02:00:00.000Z', committedAt: '2026-09-02T02:00:00.000Z', revertable: false,
  fileSavedAt: null, foldedIntoQuarter: null, stoppedHalfway: false, ...o,
})

describe('HistoryPanel', () => {
  // Failure caught: the archived import is a spreadsheet the browser downloads, so a blank tab opened before signing stayed open beside the download.
  it('Download of the saved import file opens no tab: it downloads in this page', async () => {
    vi.mocked(getImportFileUrl).mockResolvedValueOnce({ ok: true, url: 'https://files.example/import.xlsx' })
    render(<HistoryPanel rows={[row({ hasFile: true })]} />)
    fireEvent.click(screen.getByText('Download'))
    await waitFor(() => expect(tabs.downloadSignedUrl).toHaveBeenCalledWith('https://files.example/import.xlsx', 'Could not open the file. Try again.'))
    expect(tabs.openPendingTab).not.toHaveBeenCalled()
  })

  it('labels a superseded row and never offers Undo on it', () => {
    render(<HistoryPanel canEdit rows={[
      row({ id: 'i2', status: 'superseded', committedAt: null, foldedIntoQuarter: 'Sep 2026', revertable: false }),
      row({ id: 'i3', status: 'superseded', committedAt: null, foldedIntoQuarter: null }),
    ]} />)
    expect(screen.getByText('Half-applied, folded into Sep 2026 import')).toBeTruthy()
    expect(screen.getByText('Half-applied, folded into a later import')).toBeTruthy()
    expect(screen.queryByText('Undo this import')).toBeNull()
  })

  it('shows the file saved date, or a dash when unknown', () => {
    render(<HistoryPanel canEdit rows={[
      row({ id: 'a', fileSavedAt: '2026-08-20T04:00:00.000Z' }),
      row({ id: 'b', fileSavedAt: null }),
    ]} />)
    // the created/committed date column also renders <time>; the file-saved one is the only one on the 20th
    expect(document.querySelectorAll('time[datetime="2026-08-20"]').length).toBe(1)
  })

  // Failure caught: a rejected Undo call (network drop, deploy) leaves the button on "Undoing…" forever, throws into the page, or shows the server's own text.
  it('a rejected Undo call clears the busy state, shows fixed text without the raw error, and re-reads once', async () => {
    vi.mocked(revertImport).mockRejectedValueOnce(new Error('raw database text'))
    render(<HistoryPanel canEdit rows={[row({ revertable: true })]} />)
    fireEvent.click(screen.getByText('Undo this import'))
    fireEvent.click(screen.getByText('Confirm'))
    await waitFor(() => expect(screen.getByText('Undo this import')).toBeTruthy())
    expect(screen.getByText(/It may already be undone/)).toBeTruthy()
    expect(document.body.textContent).not.toContain('raw database text')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the Discard button on an ordinary waiting preview (or a committed import) would let an admin throw away a preview in use; on a stopped
  // import it is the only way to unblock new imports.
  it('offers Discard only on a stopped-half-way preview, labelled "Stopped half-way", and only to someone who can edit', () => {
    render(<HistoryPanel canEdit rows={[
      row({ id: 'p1', status: 'preview', committedAt: null, stoppedHalfway: true }),
      row({ id: 'p2', status: 'preview', committedAt: null }),
      row({ id: 'p3', status: 'committed' }),
    ]} />)
    expect(screen.getByText('Stopped half-way')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Discard' })).toHaveLength(1)
    cleanup()
    render(<HistoryPanel rows={[row({ id: 'p1', status: 'preview', committedAt: null, stoppedHalfway: true })]} />)
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull()
  })

  it('Discard asks first (dialog), calls the action for that import on confirm and refreshes once', async () => {
    vi.mocked(discardImport).mockResolvedValueOnce({ ok: true })
    safeRefresh.mockClear()
    render(<HistoryPanel canEdit rows={[row({ id: 'p1', status: 'preview', committedAt: null, stoppedHalfway: true })]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await dialog()
    expect(discardImport).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Discard'))
    await waitFor(() => expect(discardImport).toHaveBeenCalledWith('p1'))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })

  it('a refused Discard shows the action text; a rejected call shows fixed text without the raw error and re-reads once', async () => {
    vi.mocked(discardImport).mockResolvedValueOnce({ error: 'This import is no longer waiting.' })
    render(<HistoryPanel canEdit rows={[row({ id: 'p1', status: 'preview', committedAt: null, stoppedHalfway: true })]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    fireEvent.click(await dialogBtn('Discard'))
    expect(await screen.findByText('This import is no longer waiting.')).toBeTruthy()
    safeRefresh.mockClear()
    vi.mocked(discardImport).mockRejectedValueOnce(new Error('raw database text'))
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    fireEvent.click(await dialogBtn('Discard'))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(document.body.textContent).not.toContain('raw database text')
  })
})
