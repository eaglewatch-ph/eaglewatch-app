import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// The HR profile's hard / soft copy card: every badge state with its lane label, the HR-only actions (and their absence for read-only
// viewers), the confirm dialogs (Undo, Remove an old scan), the LESC upload button, delivery state, the mismatch prompt and the history.
const m = vi.hoisted(() => ({
  refresh: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }, crumb: vi.fn(),
  record: vi.fn(), viewUrl: vi.fn(), purge: vi.fn(), undoPromise: vi.fn(), resolve: vi.fn(), hrData: vi.fn(), collectData: vi.fn(),
  recordPromise: vi.fn(), markCollected: vi.fn(), carry: vi.fn(), upload: vi.fn(), put: vi.fn(async () => ({ error: null })), compress: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: m.toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.crumb }))
vi.mock('@/lib/doc201/copy-actions', () => ({ recordHardCopy: m.record, getScanHistoryUrl: m.viewUrl, purgeScanHistory: m.purge }))
vi.mock('@/lib/doc201/promise-actions', () => ({
  undoPromiseRow: m.undoPromise, resolvePromiseMismatch: m.resolve, carryToResubmission: m.carry,
  getPromiseDialogData: m.hrData, getCollectDialogData: m.collectData, recordHardCopyPromise: m.recordPromise, markOriginalCollected: m.markCollected,
}))
vi.mock('@/lib/employees/documents', () => ({ uploadLicenseScan: m.upload }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ storage: { from: () => ({ upload: m.put, remove: vi.fn(async () => ({})) }) } }) }))
vi.mock('@/lib/compress-image', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/compress-image')>()),
  compressImage: m.compress,
  imageMaxDimension: vi.fn(async () => null), // jsdom never decodes an image
}))

import Doc201CopyCard from '../Doc201CopyCard'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import type { LedgerEntry, ScanHistoryEntry } from '@/lib/doc201/copy-view'

const TODAY = '2026-11-09'
const row = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Juan Cruz', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det', document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI', record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'gen1', is_expired: false,
  soft_state: 'current', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null, promise_source: null,
  promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})
const received = (over: Partial<CopyStatusRow> = {}) => row({ possession: 'with_hr', hard_receipt_id: 7, hard_received_on: '2026-11-06', ...over })
const scan = (over: Partial<ScanHistoryEntry> = {}): ScanHistoryEntry => ({
  id: 1, docKey: 'nbi_clearance', docLabel: 'NBI', forExpiry: '2026-03-01', uploadedAt: '2026-01-05T02:00:00Z', supersededAt: '2026-11-06T02:00:00Z',
  uploadedByName: null, supersededByName: 'Ana HR', reason: 'renewal', purgedAt: null, purgePending: false, ...over,
})

function renderCard(over: Partial<React.ComponentProps<typeof Doc201CopyCard>> = {}) {
  return render(
    <Doc201CopyCard employeeId="g1" guardName="Juan Cruz" today={TODAY} rows={[row()]} ledger={[]} scans={[]} delivery={{}} mismatch={{}}
      canEdit license={null} {...over} />,
  )
}
const docItem = (key: string) => document.querySelector(`[data-doc="${key}"]`) as HTMLElement

afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  vi.resetAllMocks()
  m.record.mockResolvedValue({ ok: true, data: { receiptId: 9 } })
  m.viewUrl.mockResolvedValue({ ok: true, data: { url: 'https://signed.example/x' } })
  m.purge.mockResolvedValue({ ok: true, data: {} })
  m.undoPromise.mockResolvedValue({ ok: true, data: { ledgerId: 3, promiseId: null } })
  m.collectData.mockResolvedValue({ ok: true, data: { today: TODAY, guardName: 'Juan Cruz', lanes: [{ lane: 'current', label: 'For the current document', target: { kind: 'current', expectedGeneration: 'gen1' } }], promisers: [{ role: 'supervisor', userId: 'sup-1', label: 'Sup A (supervisor)' }] } })
  m.markCollected.mockResolvedValue({ ok: true, data: { ledgerId: 4, promiseId: 'p' } })
})

describe('badges (both lanes)', () => {
  it('shows each hard state with its Soft badge: received, overdue promise, with supervisor, missing', () => {
    renderCard({
      rows: [
        received(),
        row({ doc_key: 'ape', doc_label: 'APE', deadline: 'overdue', due_date: '2026-11-06', overdue_days: 3, promiser_role: 'guard', soft_state: 'old' }),
        row({ doc_key: 'police_clearance', doc_label: 'Police', possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06', soft_state: 'none' }),
        row({ doc_key: 'barangay_clearance', doc_label: 'Brgy', soft_state: 'unverified' }),
      ],
    })
    expect(within(docItem('nbi_clearance')).getByTestId('hard-badge-current').textContent).toBe('Hard ✓ Nov 6')
    expect(within(docItem('nbi_clearance')).getByTestId('soft-badge').textContent).toBe('Soft ✓')
    expect(within(docItem('ape')).getByTestId('hard-badge-current').textContent).toBe('Overdue 3 days (guard)')
    expect(within(docItem('ape')).getByTestId('soft-badge').textContent).toBe('Soft: old scan')
    expect(within(docItem('police_clearance')).getByTestId('hard-badge-current').textContent).toBe('With Cruz since Nov 6')
    expect(within(docItem('police_clearance')).getByTestId('soft-badge').textContent).toBe('Soft —')
    expect(within(docItem('barangay_clearance')).getByTestId('hard-badge-current').textContent).toBe('Hard missing')
    expect(within(docItem('barangay_clearance')).getByTestId('soft-badge').textContent).toBe('Soft: unverified')
  })
  it('a pending renewal lane adds its own badge suffixed "awaiting approval" next to the current one', () => {
    renderCard({ rows: [received(), row({ lane: 'pending', submission_id: 's1', soft_state: 'pending', deadline: 'due', due_date: '2026-11-20', promiser_role: 'guard' })] })
    const item = docItem('nbi_clearance')
    expect(within(item).getByTestId('hard-badge-pending').textContent).toBe('Due Nov 20 (guard) · awaiting approval')
    expect(within(item).getByTestId('hard-badge-current').textContent).toBe('Hard ✓ Nov 6')
  })
  it('a rejected / withdrawn renewal lane reads cancelled', () => {
    renderCard({ rows: [row(), row({ lane: 'pending', submission_id: 's1', lane_state: 'cancelled' })] })
    expect(within(docItem('nbi_clearance')).getByTestId('hard-badge-pending').textContent).toBe('Cancelled — renewal not accepted')
  })
})

describe('HR actions vs a read-only viewer', () => {
  it('HR sees Mark hard copy received / Set due date / Original collected on a document the guard still holds', () => {
    renderCard()
    expect(screen.getByRole('button', { name: 'Mark hard copy received' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Set due date' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Original collected' })).toBeTruthy()
  })
  it('a document HR already holds offers Undo, not Mark received', () => {
    renderCard({ rows: [received()] })
    expect(screen.queryByRole('button', { name: 'Mark hard copy received' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
  })
  it('without edit rights the badges stay and every action disappears', () => {
    renderCard({ canEdit: false, rows: [row(), received({ doc_key: 'ape', doc_label: 'APE' })], scans: [scan()], license: { typeId: 't', expiry: '2027-01-01', generation: 'g' } })
    expect(screen.getAllByTestId('hard-badge-current')).toHaveLength(2)
    for (const name of ['Mark hard copy received', 'Set due date', 'Original collected', 'Undo', 'Upload licence scan']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    expect(screen.getByText('Previous scans (1)')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })
})

describe('Mark hard copy received', () => {
  it('defaults the date to the server day, lets HR add a note and records against the PENDING lane when one exists', async () => {
    renderCard({ rows: [row(), row({ lane: 'pending', submission_id: 'sub-1' })] })
    fireEvent.click(screen.getByRole('button', { name: 'Mark hard copy received' }))
    const date = await screen.findByLabelText('Date received') as HTMLInputElement
    expect(date.value).toBe(TODAY)
    expect(date.max).toBe(TODAY)
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: 'via courier' } })
    fireEvent.click(screen.getByRole('button', { name: 'Mark received' }))
    await waitFor(() => expect(m.record).toHaveBeenCalled())
    expect(m.record).toHaveBeenCalledWith({
      employeeId: 'g1', docKey: 'nbi_clearance', action: 'received', receivedOn: TODAY, note: 'via courier', expectedReceiptId: null, forSubmissionId: 'sub-1',
    })
    await waitFor(() => expect(m.toast.success).toHaveBeenCalledWith('Hard copy recorded.'))
    expect(m.refresh).not.toHaveBeenCalled()   // the action revalidated (h21)
  })
  it('switching to the current lane sends the generation instead', async () => {
    renderCard({ rows: [row(), row({ lane: 'pending', submission_id: 'sub-1' })] })
    fireEvent.click(screen.getByRole('button', { name: 'Mark hard copy received' }))
    await screen.findByLabelText('Date received')
    fireEvent.click(screen.getAllByRole('radio')[1])
    fireEvent.click(screen.getByRole('button', { name: 'Mark received' }))
    await waitFor(() => expect(m.record).toHaveBeenCalledWith(expect.objectContaining({ expectedGeneration: 'gen1' })))
    expect(m.record.mock.calls[0][0].forSubmissionId).toBeUndefined()
  })
  it('a stale answer shows the sentence and refreshes once', async () => {
    m.record.mockResolvedValue({ error: 'This document changed since you opened it — refreshed', stale: true })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Mark hard copy received' }))
    await screen.findByLabelText('Date received')
    fireEvent.click(screen.getByRole('button', { name: 'Mark received' }))
    expect(await screen.findByText('This document changed since you opened it — refreshed')).toBeTruthy()
    expect(m.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('Undo (ConfirmActionDialog)', () => {
  it('undoing a receipt confirms first, then records a cleared row for that receipt and lane', async () => {
    renderCard({ rows: [received()] })
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(await dialog()).toBeTruthy()
    expect(m.record).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Undo'))
    await waitFor(() => expect(m.record).toHaveBeenCalledWith({
      employeeId: 'g1', docKey: 'nbi_clearance', action: 'cleared', clearsReceiptId: 7, expectedReceiptId: 7, expectedGeneration: 'gen1',
    }))
  })
  it('undoing a promise row and a collected mark go through undoPromiseRow after a confirm', async () => {
    renderCard({ rows: [
      row({ deadline: 'due', due_date: '2026-11-20', promise_ledger_id: 31, promise_kind: 'will_submit', promiser_role: 'guard' }),
      row({ doc_key: 'ape', doc_label: 'APE', possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06', promise_ledger_id: 32, promise_kind: 'collected' }),
    ] })
    fireEvent.click(within(docItem('nbi_clearance')).getByRole('button', { name: 'Undo' }))
    fireEvent.click(await dialogBtn('Undo'))
    await waitFor(() => expect(m.undoPromise).toHaveBeenCalledWith(31))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(within(docItem('ape')).getByRole('button', { name: 'Undo' }))
    fireEvent.click(await dialogBtn('Undo'))
    await waitFor(() => expect(m.undoPromise).toHaveBeenCalledWith(32))
  })
  it('Confirm received on a collected mark records the receipt "via <supervisor>" for the same lane', async () => {
    renderCard({ rows: [row({ possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06', promise_ledger_id: 32, promise_kind: 'collected' })] })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm received' }))
    fireEvent.click(await dialogBtn('Confirm received'))
    await waitFor(() => expect(m.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'received', receivedOn: TODAY, note: 'via Cruz', expectedGeneration: 'gen1' })))
  })
})

describe('HR collected on a supervisor\'s behalf', () => {
  it('opens the collected dialog with the supervisor picker and sends the picked supervisor', async () => {
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Original collected' }))
    await waitFor(() => expect(m.collectData).toHaveBeenCalledWith('g1', 'nbi_clearance', true))
    const picker = await screen.findByLabelText('Collected by') as HTMLSelectElement
    expect(within(picker).getByText('Sup A (supervisor)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Mark collected' }))
    await waitFor(() => expect(m.markCollected).toHaveBeenCalled())
    expect(m.markCollected.mock.calls[0][0]).toMatchObject({ employeeId: 'g1', docKey: 'nbi_clearance', onBehalfOfUserId: 'sup-1' })
  })
})

describe('LESC upload, delivery, mismatch, history', () => {
  const lescRow = row({ doc_key: 'lesc', doc_label: 'LESC', document_type_id: null, soft_state: 'none' })
  it('the Upload licence scan button sits on the LESC row only, for HR with a licence on file', () => {
    renderCard({ rows: [row(), lescRow], license: { typeId: 'type-sl', expiry: '2027-01-01', generation: 'lg1' } })
    expect(within(docItem('lesc')).getByRole('button', { name: 'Upload licence scan' })).toBeTruthy()
    expect(within(docItem('nbi_clearance')).queryByRole('button', { name: /licence scan/ })).toBeNull()
  })
  it('no licence on file -> no upload button; a scan already there reads Replace', () => {
    const { unmount } = renderCard({ rows: [lescRow], license: null })
    expect(screen.queryByRole('button', { name: /licence scan/ })).toBeNull()
    unmount()
    renderCard({ rows: [{ ...lescRow, soft_state: 'current' }], license: { typeId: 'type-sl', expiry: '2027-01-01', generation: 'lg1' } })
    expect(screen.getByRole('button', { name: 'Replace licence scan' })).toBeTruthy()
  })
  const pickHeic = () => {
    renderCard({ rows: [lescRow], license: { typeId: 'type-sl', expiry: '2027-01-01', generation: 'lg1' } })
    fireEvent.change(screen.getByTestId('lesc-file-input'), { target: { files: [new File(['heic'], 'licence.heic', { type: 'image/heic' })] } })
  }
  // Failure caught: the raw iPhone HEIC is stored, and the server cannot read it (no preview off iOS, left out of the combined PDF).
  it('a HEIC licence photo is uploaded and saved as the converted JPEG', async () => {
    m.put.mockResolvedValue({ error: null })
    m.compress.mockResolvedValue(new File(['jpeg-bytes'], 'licence.jpg', { type: 'image/jpeg' }))
    m.upload.mockResolvedValue({ ok: true, data: { id: 'r9' } })
    pickHeic()
    await waitFor(() => expect(m.upload).toHaveBeenCalled())
    expect(m.put).toHaveBeenCalledWith(expect.stringMatching(/licence\.jpg$/), expect.objectContaining({ name: 'licence.jpg' }), expect.objectContaining({ contentType: 'image/jpeg' }))
    expect(m.upload).toHaveBeenCalledWith(expect.objectContaining({ fileName: 'licence.jpg', mimeType: 'image/jpeg', fileSize: 10 }))
  })
  // Failure caught: a photo that could not be converted is stored anyway, or the button stays stuck on "Uploading…".
  it('a failed photo conversion uploads nothing and frees the button', async () => {
    m.compress.mockRejectedValue(new Error('decode failed'))
    pickHeic()
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith('Could not process this photo. Try retaking it as JPEG.'))
    expect(m.put).not.toHaveBeenCalled()
    expect(m.upload).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upload licence scan' })).toHaveProperty('disabled', false))
  })
  it('shows the delivery state of the active promise and the Keep / Cancel prompt for a mismatch', async () => {
    m.resolve.mockResolvedValue({ ok: true, data: { ledgerId: 5, promiseId: 'p1' } })
    renderCard({
      rows: [row({ deadline: 'due', due_date: '2026-11-20', promise_id: 'p1', promise_ledger_id: 31, promise_kind: 'will_submit', promise_version_check: 'mismatch', promiser_role: 'guard' })],
      delivery: { p1: { promise_id: 'p1', state: 'sent', sent_at: '2026-11-06T01:00:00Z', attempts: 1 } },
      mismatch: { '31': { submittedAt: '2026-11-06T02:00:00Z', promisedExpiry: '2027-05-01' } },
    })
    expect(screen.getByTestId('delivery-state').textContent).toBe('Reminder sent Nov 6')
    expect(screen.getByText(/Due date from the renewal submitted Nov 6, 2026 \(expiry May 1, 2027\); record now says Mar 1, 2027/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }))
    await waitFor(() => expect(m.resolve).toHaveBeenCalledWith(31, 'keep'))
  })
  it('lists the receipt / promise history with who and when, struck through when undone', () => {
    const e = (over: Partial<LedgerEntry>): LedgerEntry => ({
      id: 1, action: 'received', docKey: 'nbi_clearance', docLabel: 'NBI', lane: 'current', receivedOn: '2026-11-06', note: null, promiseKind: null, promisedBy: null,
      collectedOn: null, promiserRole: null, promiserName: null, recordedByName: 'Ana HR', createdAt: '2026-11-06T02:00:00Z', undone: false, carried: false, versionCheck: null, promiseId: null, ...over,
    })
    renderCard({ ledger: [e({ id: 2 }), e({ id: 1, action: 'promised', promiseKind: 'will_submit', promisedBy: '2026-11-20', promiserRole: 'guard', promiserName: 'Juan Cruz', undone: true, carried: true })] })
    const list = screen.getByLabelText('Receipt and due-date history')
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(list.textContent).toContain('Received Nov 6, 2026')
    expect(list.textContent).toContain('carried')
    expect(list.textContent).toContain('(undone)')
    expect(screen.getByText('Receipt and due-date history (2)')).toBeTruthy()
  })
})

describe('Previous scans (n)', () => {
  it('lists version / expiry, uploaded, replaced on/by and reason; View opens the signed URL', async () => {
    const tab = { closed: false, close: vi.fn(), location: { href: '' } }
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    renderCard({ scans: [scan()] })
    const list = screen.getByLabelText('Previous scans')
    expect(list.textContent).toContain('Expiry')
    expect(list.textContent).toContain('replaced')
    expect(list.textContent).toContain('by Ana HR')
    expect(list.textContent).toContain('Replaced by a renewal')
    fireEvent.click(within(list).getByRole('button', { name: 'View' }))
    await waitFor(() => expect(m.viewUrl).toHaveBeenCalledWith(1))
    // The tab opens inside the click (before the signing call), then is pointed at the signed URL.
    await waitFor(() => expect(tab.location.href).toBe('https://signed.example/x'))
    expect(open).toHaveBeenCalledTimes(1)
    open.mockRestore()
  })
  it('a missing file toasts "File no longer available" and opens nothing', async () => {
    m.viewUrl.mockResolvedValue({ error: 'File no longer available' })
    const tab = { closed: false, close: vi.fn(), location: { href: '' } }
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    renderCard({ scans: [scan()] })
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith('File no longer available'))
    // The tab opened in the click is closed again and never pointed anywhere.
    await waitFor(() => expect(tab.close).toHaveBeenCalledTimes(1))
    expect(tab.location.href).toBe('')
    open.mockRestore()
  })
  it('Remove confirms first, then purges once and repaints once', async () => {
    renderCard({ scans: [scan({ id: 5 })] })
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(await dialog()).toBeTruthy()
    expect(m.purge).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(m.purge).toHaveBeenCalledWith(5))
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })
  it('a rejected Remove with the server unreachable: no refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    m.purge.mockRejectedValue(new Error('network'))
    renderCard({ scans: [scan({ id: 5 })] })
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(m.purge).toHaveBeenCalledWith(5))
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })
  it('a purged scan reads "Removed <date>" with no View / Remove', () => {
    renderCard({ scans: [scan({ purgedAt: '2026-11-08T02:00:00Z' })] })
    const list = screen.getByLabelText('Previous scans')
    expect(list.textContent).toContain('Removed')
    expect(within(list).queryByRole('button')).toBeNull()
  })
})
