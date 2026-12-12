import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

// voidDocument no longer revalidatePath — ArchiveTable.performVoid's router.refresh() is the
// ONLY repaint: exactly once on ok, never on a returned error (nothing was written). A rejected call repaints through useSafeRefresh (probe first).
const { voidDoc, signed, refresh, push, toast } = vi.hoisted(() => ({
  voidDoc: vi.fn(),
  signed: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }), usePathname: () => '/dashboard/admin/manhour/archive' }))
vi.mock('sonner', () => ({ toast }))
vi.mock('../actions', () => ({ voidDocument: voidDoc, getArchiveSignedUrl: signed }))
const tabs = vi.hoisted(() => ({ openPendingTab: vi.fn(() => ({ show: vi.fn(), cancel: vi.fn() })), downloadSignedUrl: vi.fn(() => true) }))
vi.mock('@/lib/ui/new-tab-fallback', () => tabs)
vi.mock('../UploadButton', () => ({ default: () => null }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

import ArchiveTable, { type ArchiveRow } from '../ArchiveTable'

const row: ArchiveRow = {
  id: 'doc-1', source: 'archived', detachmentName: 'Site A', docType: 'dmc', dmcPeriodType: null, periodLabel: 'P-2026-09A',
  periodStart: '2026-09-01', periodEnd: '2026-09-15', displayName: 'scan-one.pdf', fileKind: 'pdf',
  occurredAt: '2026-09-16T02:00:00Z', actorName: 'Admin', notes: null, signed: null, voidable: true,
}

async function openVoidDialog() {
  render(<ArchiveTable rows={[row]} source="all" det="" type="" q="" page={1} pageSize={25} totalPages={1} total={1} canEdit />)
  fireEvent.click(screen.getAllByRole('button', { name: /^Void$/ })[0])
  return await screen.findByRole('button', { name: 'Void document' })
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ArchiveTable.performVoid refresh', () => {
  it('voidDocument ok → toast + refresh ×1', async () => {
    voidDoc.mockResolvedValue({ ok: true })
    fireEvent.click(await openVoidDialog())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(voidDoc).toHaveBeenCalledWith('doc-1')
    expect(toast.success).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Void document' })).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('voidDocument error → error toast, refresh ×0', async () => {
    voidDoc.mockResolvedValue({ ok: false, error: 'Document is already voided.' })
    fireEvent.click(await openVoidDialog())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Document is already voided.'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Void document' })).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
  })

  it('voidDocument REJECTS (the single update may have landed): short error toast, dialog stays open and re-enables, refresh ×1', async () => {
    voidDoc.mockRejectedValue(new Error('Failed to find Server Action'))
    fireEvent.click(await openVoidDialog())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Void failed — check your connection and try again.')
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Void document' })).toBeEnabled())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('voidDocument REJECTS with the server unreachable: no refresh, connection toast shown, fixed failure text stays', async () => {
    ping.setReachable(false)
    voidDoc.mockRejectedValue(new Error('Failed to find Server Action'))
    fireEvent.click(await openVoidDialog())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('Void failed — check your connection and try again.')
    expect(screen.getByRole('button', { name: 'Void document' })).toBeInTheDocument()
  })

  it('a returned error after a rejected void (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    voidDoc.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    fireEvent.click(await openVoidDialog())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    voidDoc.mockResolvedValueOnce({ ok: false, error: 'Document is already voided.' })
    fireEvent.click(screen.getByRole('button', { name: 'Void document' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('opening a file whose signed-url call REJECTS shows fixed text and does not refresh', async () => {
    signed.mockRejectedValue(new Error('Failed to find Server Action'))
    render(<ArchiveTable rows={[row]} source="all" det="" type="" q="" page={1} pageSize={25} totalPages={1} total={1} canEdit />)
    fireEvent.click(screen.getAllByRole('button', { name: /view/i })[0])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not open the file — check your connection and try again.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    ['ok', { ok: true, data: { url: 'https://example.test/file.pdf' } }],
    ['a returned error', { ok: false, error: 'File not found.' }],
  ])('opening a file (%s) after a rejected void left a refresh owed runs that refresh once the server answers', async (_label, result) => {
    ping.setReachable(false)
    voidDoc.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    fireEvent.click(await openVoidDialog())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    signed.mockResolvedValueOnce(result)
    fireEvent.click(screen.getAllByRole('button', { name: /view/i, hidden: true })[0])
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('ArchiveTable.onView spreadsheet rows', () => {
  // Failure caught: a spreadsheet is downloaded by the browser, not shown, so the blank tab opened before signing stayed open beside the download.
  it('View on an XLSX row downloads in this page and opens no tab', async () => {
    signed.mockResolvedValue({ ok: true, data: { url: 'https://files.example/sheet.xlsx' } })
    render(<ArchiveTable rows={[{ ...row, displayName: 'sheet.xlsx', fileKind: 'xlsx' }]} source="all" det="" type="" q="" page={1} pageSize={25} totalPages={1} total={1} canEdit />)
    fireEvent.click(screen.getAllByRole('button', { name: /^View$/ })[0])
    await waitFor(() => expect(tabs.downloadSignedUrl).toHaveBeenCalledWith('https://files.example/sheet.xlsx', 'Could not generate a link for this file.'))
    expect(tabs.openPendingTab).not.toHaveBeenCalled()
  })
})
