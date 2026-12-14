import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// BulkAttachDocumentsDialog.uploadRow: a lost response must never delete a scan a saved record points at.
// One batch of four rows through the real pool:
//   a.pdf  existing record -> attachDocumentFile REJECTS          -> kept, "may already be attached", breadcrumb
//   b.pdf  new record      -> upsertDocumentRecord returns uncertain -> kept, res.error shows
//   c.pdf  new record      -> upsertDocumentRecord definite refusal  -> removed (only this row's own object)
//   d.pdf  new record      -> success                              -> Attached
// storage.remove runs for the definite-refusal row ONLY, and the batch refreshes exactly once.
const { refresh, breadcrumb, upload, remove, attach, upsert, compress, licenseScan } = vi.hoisted(() => ({
  refresh: vi.fn(), breadcrumb: vi.fn(), upload: vi.fn(), remove: vi.fn(), attach: vi.fn(), upsert: vi.fn(), compress: vi.fn(), licenseScan: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ storage: { from: () => ({ upload, remove }) } }) }))
vi.mock('@/lib/employees/documents', () => ({ attachDocumentFile: attach, upsertDocumentRecord: upsert, uploadLicenseScan: licenseScan }))
vi.mock('@/lib/compress-image', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/compress-image')>()),
  compressImage: compress,
  imageMaxDimension: vi.fn(async () => null),
}))

import { BulkAttachDocumentsDialog } from '../BulkAttachDocumentsDialog'
import type { DocumentType } from '@/lib/employees/document-types'
import type { DocumentRecord } from '@/lib/employees/documents'

const mkType = (id: string, label: string): DocumentType => ({
  id, key: `k_${id}`, label, default_validity_months: null, requires_expiry: false, is_required: false,
  applies_to: 'all', reminder_days: [30], sort_order: 1, is_active: true,
})
const TYPES = [mkType('t1', 'Type One'), mkType('t2', 'Type Two'), mkType('t3', 'Type Three'), mkType('t4', 'Type Four')]
const EXISTING: DocumentRecord = {
  id: 'rec-1', employee_id: 'emp-1', document_type_id: 't1', document_number: null, issue_date: null, expiry_date: null,
  file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null,
}
const MAYBE_ATTACHED = 'Attach failed — check your connection and try again. It may already be attached.'
const MAYBE_SAVED = 'Save failed — check your connection and try again. It may already be saved.'
const REFUSED = 'Could not save the document — try again.'

const FILING_A = '11111111-1111-4111-8111-111111111111'
const FILING_B = '22222222-2222-4222-8222-222222222222'

const pdf = (name: string) => new File(['%PDF'], name, { type: 'application/pdf' })

function mount() {
  return render(
    <BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={TYPES} records={[EXISTING]} open onOpenChange={() => {}} />,
  )
}

async function addAndAssign(names: string[], typeIds: string[]) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: names.map(pdf) } })
  await waitFor(() => expect(screen.getAllByText('Ready')).toHaveLength(names.length))
  names.forEach((n, i) => {
    fireEvent.change(screen.getByLabelText(`Document type for ${n}`), { target: { value: typeIds[i] } })
  })
}

const rowOf = (name: string) => screen.getByText(name).closest('tr') as HTMLElement
const keyFor = (name: string) =>
  (upload.mock.calls.map((c) => c[0] as string).find((k) => k.endsWith(name)) as string)

let ping: ReturnType<typeof stubPing>
function setup() {
  ping = stubPing()
  upload.mockResolvedValue({ error: null })
  remove.mockResolvedValue({ error: null })
}

afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.unstubAllGlobals()
  // clearAllMocks keeps the vi.mock factory implementations (imageMaxDimension); the hoisted fns are reset by name so a
  // per-test stub or queued once-value never leaks into the next test (setup() re-arms upload/remove).
  vi.clearAllMocks()
  for (const m of [refresh, breadcrumb, upload, remove, attach, upsert, compress, licenseScan]) m.mockReset()
})

describe('BulkAttachDocumentsDialog — failed rows never orphan a record', () => {
  it('a rejected row with the server unreachable: no refresh after the batch, the row keeps its failure text', async () => {
    setup()
    ping.setReachable(false)
    attach.mockRejectedValue(new Error('network'))
    mount()
    await addAndAssign(['a.pdf'], ['t1'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(within(rowOf('a.pdf')).getByRole('alert')).toHaveTextContent(MAYBE_ATTACHED))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(within(rowOf('a.pdf')).getByRole('alert')).toHaveTextContent(MAYBE_ATTACHED)
  })

  it('rejected + uncertain rows keep their object; only the definite refusal is removed; one refresh', async () => {
    setup()
    attach.mockRejectedValue(new Error('An unexpected response was received from the server.'))
    upsert.mockImplementation(async (input: { filePath: string }) => {
      if (input.filePath.endsWith('b.pdf')) return { ok: false, error: MAYBE_SAVED, uncertain: true }
      if (input.filePath.endsWith('c.pdf')) return { ok: false, error: REFUSED }
      return { ok: true, data: { id: 'rec-9' } }
    })
    mount()
    await addAndAssign(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'], ['t1', 't2', 't3', 't4'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 4' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    expect(within(rowOf('a.pdf')).getByRole('alert')).toHaveTextContent(MAYBE_ATTACHED)
    expect(screen.queryByText(/unexpected response/)).toBeNull()
    expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent(MAYBE_SAVED)
    expect(within(rowOf('c.pdf')).getByRole('alert')).toHaveTextContent(REFUSED)
    expect(within(rowOf('d.pdf')).getByText('Attached')).toBeInTheDocument()

    // Only the definite-refusal row's own object is removed.
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith([keyFor('c.pdf')])
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'documents:attach-file')
    expect(refresh).toHaveBeenCalledTimes(1)
    // Retry stays available on the uncertain rows.
    expect(within(rowOf('a.pdf')).getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(within(rowOf('b.pdf')).getByRole('button', { name: 'Retry' })).toBeEnabled()
  })

  it('a stale row (the record changed since the dialog loaded) shows the stale message, removes only its own object, is not Attached, and the other row carries on', async () => {
    setup()
    const STALE = 'This document changed since you opened it — refreshed'
    attach.mockResolvedValue({ ok: false, error: STALE, stale: true })
    upsert.mockResolvedValue({ ok: true, data: { id: 'rec-9' } })
    render(
      <BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={TYPES} records={[{ ...EXISTING, generation: 'gen-1' }]} open onOpenChange={() => {}} />,
    )
    await addAndAssign(['a.pdf', 'd.pdf'], ['t1', 't4'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 2' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    expect(attach.mock.calls[0][0]).toMatchObject({ id: 'rec-1', expectedGeneration: 'gen-1' })
    expect(within(rowOf('a.pdf')).getByRole('alert')).toHaveTextContent(STALE)
    expect(within(rowOf('a.pdf')).queryByText('Attached')).toBeNull()
    expect(within(rowOf('d.pdf')).getByText('Attached')).toBeInTheDocument()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith([keyFor('a.pdf')])
  })

  it('a rejected create (no existing record) uses the Save sentence and the save-record breadcrumb', async () => {
    setup()
    upsert.mockRejectedValue(new Error('Failed to fetch'))
    mount()
    await addAndAssign(['b.pdf'], ['t2'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent(MAYBE_SAVED)
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'documents:save-record')
  })

  it('retry after a committed insert gets the definite duplicate sentence and removes only its own new object', async () => {
    setup()
    const DUP = 'This employee already has a record for that document type — edit it instead.'
    upsert
      .mockResolvedValueOnce({ ok: false, error: MAYBE_SAVED, uncertain: true })
      .mockResolvedValueOnce({ ok: false, error: DUP })
    mount()
    await addAndAssign(['b.pdf'], ['t2'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent(MAYBE_SAVED))
    expect(remove).not.toHaveBeenCalled()
    const firstKey = upload.mock.calls[0][0] as string

    fireEvent.click(within(rowOf('b.pdf')).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent(DUP))
    expect(remove).toHaveBeenCalledTimes(1)
    const secondKey = upload.mock.calls[1][0] as string
    expect(remove).toHaveBeenCalledWith([secondKey])
    expect(secondKey).not.toBe(firstKey)
  })

  it('an upload { error } shows the same upload sentence as a thrown upload; nothing saved, nothing removed', async () => {
    setup()
    upload.mockResolvedValue({ error: { message: 'Bucket not found: employee-documents' } })
    mount()
    await addAndAssign(['b.pdf'], ['t2'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.'))
    expect(screen.queryByText(/Bucket not found/)).toBeNull()
    expect(upsert).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('every upload returning { error } with the server unreachable: no row reached the server, so no refresh at all', async () => {
    setup()
    ping.setReachable(false)
    upload.mockResolvedValue({ error: { message: 'Bucket not found: employee-documents' } })
    mount()
    await addAndAssign(['a.pdf', 'b.pdf'], ['t1', 't2'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 2' }))
    await waitFor(() => expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.'))
    await waitFor(() => expect(within(rowOf('a.pdf')).getByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.'))
    await settleProbes()
    expect(upsert).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('one row saved, then the connection drops and a later upload fails: no bare refresh, the connection toast shows, the failed row stays', async () => {
    setup()
    upsert.mockResolvedValue({ ok: true, data: { id: 'rec-9' } })
    upload.mockImplementation(async (key: string) => {
      if (key.endsWith('b.pdf')) { ping.setReachable(false); return { error: { message: 'Failed to fetch' } } }
      return { error: null }
    })
    mount()
    await addAndAssign(['a.pdf', 'b.pdf'], ['t2', 't3'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 2' }))
    await waitFor(() => expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(within(rowOf('a.pdf')).getByText('Attached')).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
    expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent('Upload failed')
  })

  it('an upload that throws shows the upload sentence and removes the possibly-landed object (no record can point at it)', async () => {
    setup()
    upload.mockRejectedValue(new Error('socket hang up'))
    mount()
    await addAndAssign(['b.pdf'], ['t2'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.'))
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(upsert).not.toHaveBeenCalled()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith([upload.mock.calls[0][0]])
  })

  it('a NEXT_REDIRECT rejection shows nothing, deletes nothing, and leaves the row retryable', async () => {
    setup()
    upsert.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    mount()
    await addAndAssign(['b.pdf'], ['t2'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(upsert).toHaveBeenCalled())
    await waitFor(() => expect(within(rowOf('b.pdf')).getByText('Ready')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a photo that fails compression shows the fixed sentence, not the thrown text', async () => {
    setup()
    compress.mockRejectedValue(new Error('createImageBitmap: The source image could not be decoded.'))
    mount()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['x'], 'scan.heic', { type: 'image/heic' })] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not process this photo. Try retaking it as JPEG.')
    expect(screen.queryByText(/could not be decoded/)).toBeNull()
  })
})

describe('BulkAttachDocumentsDialog — resignation letter (#2607)', () => {
  it('a letter row without a last working day is refused before any upload; the label says what the date is', async () => {
    setup()
    const LETTER: DocumentType = { ...mkType('tl', 'Resignation letter'), key: 'resignation_letter' }
    render(<BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={[...TYPES, LETTER]} records={[EXISTING]} open onOpenChange={() => {}} />)
    await addAndAssign(['l.pdf'], ['tl'])
    expect(screen.getByLabelText('Last working day for l.pdf')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(within(rowOf('l.pdf')).getByRole('alert')).toHaveTextContent('Enter the last working day.'))
    expect(upload).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
  })

  it('a scan for a letter left from a previous employment is refused before any upload (no file-only attach under the old date)', async () => {
    setup()
    const LETTER: DocumentType = { ...mkType('tl', 'Resignation letter'), key: 'resignation_letter' }
    const OLD_LETTER: DocumentRecord = { ...EXISTING, id: 'rec-l', document_type_id: 'tl', expiry_date: '2026-01-01', letter_live: false }
    render(<BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={[...TYPES, LETTER]} records={[EXISTING, OLD_LETTER]} open onOpenChange={() => {}} />)
    await addAndAssign(['l.pdf'], ['tl'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(within(rowOf('l.pdf')).getByRole('alert')).toHaveTextContent('Edit dialog'))
    expect(upload).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
  })

  it('R2-B3: a letter whose liveness is unknown (not true) is refused before any upload', async () => {
    setup()
    const LETTER: DocumentType = { ...mkType('tl', 'Resignation letter'), key: 'resignation_letter' }
    const UNKNOWN_LETTER: DocumentRecord = { ...EXISTING, id: 'rec-l', document_type_id: 'tl', expiry_date: '2026-12-01' }
    render(<BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={[...TYPES, LETTER]} records={[EXISTING, UNKNOWN_LETTER]} open onOpenChange={() => {}} />)
    await addAndAssign(['l.pdf'], ['tl'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(within(rowOf('l.pdf')).getByRole('alert')).toHaveTextContent(/reload/i))
    expect(upload).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
  })

  it('a scan for a live letter is attached to its record (the server decides liveness on every attach)', async () => {
    setup()
    const LETTER: DocumentType = { ...mkType('tl', 'Resignation letter'), key: 'resignation_letter' }
    const LIVE_LETTER: DocumentRecord = { ...EXISTING, id: 'rec-l', document_type_id: 'tl', expiry_date: '2026-12-01', letter_live: true, filing_id: FILING_A }
    render(<BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={[...TYPES, LETTER]} records={[EXISTING, LIVE_LETTER]} open onOpenChange={() => {}} />)
    await addAndAssign(['l.pdf'], ['tl'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(attach).toHaveBeenCalled())
    expect(attach.mock.calls[0][0]).toMatchObject({ id: 'rec-l', expectedFilingId: FILING_A })
  })

  it('R2-B1: a queued letter row keeps the filing it was chosen for after a refresh brings a new filing: Retry still sends the old one and the row says to remove it', async () => {
    setup()
    const LETTER: DocumentType = { ...mkType('tl', 'Resignation letter'), key: 'resignation_letter' }
    const letterFiled = (filing: string): DocumentRecord => ({ ...EXISTING, id: 'rec-l', document_type_id: 'tl', expiry_date: '2026-12-01', letter_live: true, filing_id: filing })
    const ui = (records: DocumentRecord[]) => <BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={[...TYPES, LETTER]} records={records} open onOpenChange={() => {}} />
    const { rerender } = render(ui([EXISTING, letterFiled(FILING_A)]))
    await addAndAssign(['l.pdf'], ['tl'])
    // The guard exits and is rehired and the same last day is saved again: the page refresh delivers filing B for the same record.
    rerender(ui([EXISTING, letterFiled(FILING_B)]))
    attach.mockResolvedValue({ ok: false, error: 'This document changed since you opened it — refreshed', stale: true })
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1))
    expect(attach.mock.calls[0][0]).toMatchObject({ expectedFilingId: FILING_A })
    await waitFor(() => expect(within(rowOf('l.pdf')).getByRole('alert')).toHaveTextContent('Remove this row and choose the file again.'))
    fireEvent.click(within(rowOf('l.pdf')).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(2))
    expect(attach.mock.calls[1][0]).toMatchObject({ expectedFilingId: FILING_A })
  })

  it('R3-B1: a queued letter row keeps the letter version (generation) it was chosen for when a refresh brings a corrected last day under the same filing', async () => {
    setup()
    const LETTER: DocumentType = { ...mkType('tl', 'Resignation letter'), key: 'resignation_letter' }
    const letterAt = (generation: string): DocumentRecord => ({ ...EXISTING, id: 'rec-l', document_type_id: 'tl', expiry_date: '2026-12-01', letter_live: true, filing_id: FILING_A, generation })
    const ui = (records: DocumentRecord[]) => <BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={[...TYPES, LETTER]} records={records} open onOpenChange={() => {}} />
    const { rerender } = render(ui([EXISTING, letterAt('g1')]))
    await addAndAssign(['l.pdf'], ['tl'])
    // Another editor corrects the last working day: the filing id is kept, the generation moves.
    rerender(ui([EXISTING, letterAt('g2')]))
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1))
    expect(attach.mock.calls[0][0]).toMatchObject({ expectedFilingId: FILING_A, expectedGeneration: 'g1' })
  })
})

describe('BulkAttachDocumentsDialog — every row pins its version when queued', () => {
  it('a non-letter row queued at generation g1 still sends g1 after a refresh brings g2, so the server refuses it as stale instead of verifying the scan for a version the user never chose', async () => {
    setup()
    const at = (generation: string): DocumentRecord => ({ ...EXISTING, generation })
    const ui = (records: DocumentRecord[]) => <BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={TYPES} records={records} open onOpenChange={() => {}} />
    const { rerender } = render(ui([at('g1')]))
    await addAndAssign(['a.pdf'], ['t1'])
    // Another admin edits the record: the page refresh delivers g2 before the user presses Upload (or Retry).
    rerender(ui([at('g2')]))
    attach.mockResolvedValue({ ok: false, error: 'This document changed since you opened it — refreshed', stale: true })
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1))
    expect(attach.mock.calls[0][0]).toMatchObject({ id: 'rec-1', expectedGeneration: 'g1' })
    await waitFor(() => expect(within(rowOf('a.pdf')).getByRole('alert')).toHaveTextContent('Remove this row and choose the file again.'))
    fireEvent.click(within(rowOf('a.pdf')).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(2))
    expect(attach.mock.calls[1][0]).toMatchObject({ expectedGeneration: 'g1' })
  })

  it('a Security License row queued at licence generation l1 still sends l1 (and its expiry) after a refresh brings l2, so the old scan is never verified for the renewed licence', async () => {
    setup()
    const LICENSE: DocumentType = { ...mkType('tlic', 'Security License'), key: 'security_license' }
    const ui = (license: { expiry: string | null; generation: string | null }) => (
      <BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={[...TYPES, LICENSE]} records={[]} license={license} open onOpenChange={() => {}} />
    )
    const { rerender } = render(ui({ expiry: '2027-01-01', generation: 'l1' }))
    await addAndAssign(['lic.pdf'], ['tlic'])
    // Another administrator renews the licence: the page refresh delivers l2 before Upload (or Retry).
    rerender(ui({ expiry: '2028-01-01', generation: 'l2' }))
    licenseScan.mockResolvedValue({ ok: false, error: 'This document changed since you opened it — refreshed', stale: true })
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(licenseScan).toHaveBeenCalledTimes(1))
    expect(licenseScan.mock.calls[0][0]).toMatchObject({ expectedLicenseGeneration: 'l1', expectedLicenseExpiry: '2027-01-01' })
    await waitFor(() => expect(within(rowOf('lic.pdf')).getByRole('alert')).toHaveTextContent('Remove this row and choose the file again.'))
    fireEvent.click(within(rowOf('lic.pdf')).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(licenseScan).toHaveBeenCalledTimes(2))
    expect(licenseScan.mock.calls[1][0]).toMatchObject({ expectedLicenseGeneration: 'l1', expectedLicenseExpiry: '2027-01-01' })
  })

  it('a row queued when its document type had no record is refused as stale, before any upload, once another administrator has created that record (no unchecked scan replacement)', async () => {
    setup()
    const created: DocumentRecord = { ...EXISTING, id: 'rec-2', document_type_id: 't2', generation: 'g9', file_path: 'other/scan.pdf' }
    const ui = (records: DocumentRecord[]) => <BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={TYPES} records={records} open onOpenChange={() => {}} />
    const { rerender } = render(ui([EXISTING]))
    await addAndAssign(['b.pdf'], ['t2'])
    rerender(ui([EXISTING, created]))
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(within(rowOf('b.pdf')).getByRole('alert')).toHaveTextContent('Remove this row and choose the file again.'))
    expect(attach).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
  })

  it('a record that arrives in props while a batch runs is pinned with its real generation when a row is queued for it afterwards (never a null, unchecked one)', async () => {
    setup()
    const created: DocumentRecord = { ...EXISTING, id: 'rec-2', document_type_id: 't2', generation: 'g9', file_path: 'other/scan.pdf' }
    const ui = (records: DocumentRecord[]) => <BulkAttachDocumentsDialog employeeId="emp-1" documentTypes={TYPES} records={records} open onOpenChange={() => {}} />
    const { rerender } = render(ui([{ ...EXISTING, generation: 'g1' }]))
    await addAndAssign(['a.pdf'], ['t1'])
    let finish!: (v: unknown) => void
    attach.mockReturnValueOnce(new Promise((r) => { finish = r }))
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1))
    // Another administrator creates the t2 record; the page refresh delivers it while the batch is still running.
    rerender(ui([{ ...EXISTING, generation: 'g1' }, created]))
    finish({ ok: true })
    await waitFor(() => expect(within(rowOf('a.pdf')).getByText('Attached')).toBeInTheDocument())
    await addAndAssign(['b.pdf'], ['t2'])
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1' }))
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(2))
    expect(attach.mock.calls[1][0]).toMatchObject({ id: 'rec-2', expectedGeneration: 'g9' })
  })
})

