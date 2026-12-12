import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// DocumentRecordDialog.onSubmit: a lost response must never delete a scan a saved record points at.
//  - upload { error }: nothing was stored or referenced -> upload sentence, remove x0, refresh x0
//  - save RETURNS a definite refusal (ok:false, no uncertain): the row was not written -> remove x1 (the new path),
//    res.error shows, refresh x0
//  - save RETURNS uncertain: the row may exist -> remove x0, res.error (maybe-done sentence), refresh x1
//  - save REJECTS: remove x0, maybeDoneText + breadcrumb, refresh x1; a NEXT_REDIRECT is silent and deletes nothing
//  - photo compression failure: fixed sentence, never the thrown text
const { refresh, breadcrumb, upload, remove, save, compress } = vi.hoisted(() => ({
  refresh: vi.fn(), breadcrumb: vi.fn(), upload: vi.fn(), remove: vi.fn(), save: vi.fn(), compress: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ storage: { from: () => ({ upload, remove }) } }) }))
vi.mock('@/lib/employees/documents', () => ({ upsertDocumentRecord: save }))
vi.mock('@/lib/compress-image', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/compress-image')>()),
  compressImage: compress,
  imageMaxDimension: vi.fn(async () => null),
}))

import { DocumentRecordDialog } from '../DocumentRecordDialog'
import { SafeRefreshSettler } from '@/components/offline/SafeRefreshSettler'
import type { DocumentType } from '@/lib/employees/document-types'

const TYPE: DocumentType = {
  id: 't1', key: 'nbi_clearance', label: 'NBI clearance', default_validity_months: 12, requires_expiry: true,
  is_required: true, applies_to: 'all', reminder_days: [30], sort_order: 1, is_active: true,
}
// Mounts that do not exercise the proof key pass an unknown licence version (nothing is sent).
const NO_GEN = { known: false } as const
const MAYBE_SAVED = 'Save failed — check your connection and try again. It may already be saved.'

function mount(onSaved = vi.fn()) {
  const utils = render(
    <DocumentRecordDialog employeeId="emp-1" documentTypes={[TYPE]} licenseGeneration={NO_GEN} open onOpenChange={() => {}} onSaved={onSaved} />,
  )
  return { ...utils, onSaved }
}

async function fillAndSave(file: File = new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })) {
  fireEvent.change(document.getElementById('doc-type') as HTMLSelectElement, { target: { value: 't1' } })
  fireEvent.change(document.getElementById('doc-file') as HTMLInputElement, { target: { files: [file] } })
  await screen.findByText(/scan\.pdf/)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  upload.mockResolvedValue({ error: null })
  remove.mockResolvedValue({ error: null })
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.unstubAllGlobals()
  // clearAllMocks keeps the vi.mock factory implementations (imageMaxDimension); the hoisted fns are reset by name so a
  // per-test stub never leaks into the next test (beforeEach re-arms upload/remove).
  vi.clearAllMocks()
  for (const m of [refresh, breadcrumb, upload, remove, save, compress]) m.mockReset()
})

describe('DocumentRecordDialog — failed saves never orphan a record', () => {
  it('upload { error }: shows the upload sentence (not the storage text), deletes nothing, no refresh', async () => {
    upload.mockResolvedValue({ error: { message: 'Bucket not found: employee-documents' } })
    mount()
    await fillAndSave()
    expect(await screen.findByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.')
    expect(screen.queryByText(/Bucket not found/)).toBeNull()
    expect(save).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('definite returned refusal: removes the new object, shows res.error, no refresh', async () => {
    save.mockResolvedValue({ ok: false, error: 'Could not save the document — try again.' })
    const { onSaved } = mount()
    await fillAndSave()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the document — try again.')
    const uploadedKey = upload.mock.calls[0][0] as string
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith([uploadedKey])
    expect(refresh).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('stale refusal (document changed since open): sends the opened generation, shows the stale message, removes the new object, one refresh, never claims success', async () => {
    const STALE = 'This document changed since you opened it — refreshed'
    save.mockResolvedValue({ ok: false, error: STALE, stale: true })
    const onSaved = vi.fn()
    const rec = {
      id: 'rec-1', employee_id: 'emp-1', document_type_id: 't1', document_number: null, issue_date: null, expiry_date: null,
      file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null, pending_renewal_id: null, generation: 'gen-1',
    }
    render(<DocumentRecordDialog employeeId="emp-1" documentTypes={[TYPE]} licenseGeneration={NO_GEN} record={rec} open onOpenChange={() => {}} onSaved={onSaved} />)
    fireEvent.change(document.getElementById('doc-file') as HTMLInputElement, { target: { files: [new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })] } })
    await screen.findByText(/scan\.pdf/)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(STALE)
    expect(save.mock.calls[0][0]).toMatchObject({ id: 'rec-1', expectedGeneration: 'gen-1' })
    // Definite refusal: the object it just uploaded is an orphan; the message says "refreshed", so the list is repainted once.
    expect(remove).toHaveBeenCalledWith([upload.mock.calls[0][0] as string])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('returned uncertain: keeps the object, shows the maybe-done sentence, one refresh', async () => {
    save.mockResolvedValue({ ok: false, error: MAYBE_SAVED, uncertain: true })
    mount()
    await fillAndSave()
    expect(await screen.findByRole('alert')).toHaveTextContent(MAYBE_SAVED)
    expect(remove).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejected: keeps the object, shows maybeDoneText not the thrown text, breadcrumb, one refresh', async () => {
    save.mockRejectedValue(new Error('An unexpected response was received from the server.'))
    const { rerender } = mount()
    await fillAndSave()
    expect(await screen.findByRole('alert')).toHaveTextContent(MAYBE_SAVED)
    expect(screen.queryByText(/unexpected response/)).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    // The dialog stays open with the typed form: the repaint is owed to the close, never under it.
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    rerender(<DocumentRecordDialog employeeId="emp-1" documentTypes={[TYPE]} licenseGeneration={NO_GEN} open={false} onOpenChange={() => {}} onSaved={vi.fn()} />)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'documents:save-record')
  })

  it('rejected, then the host unmounts the open dialog (a literal open): the owed refresh is handed to the settler and runs', async () => {
    save.mockRejectedValue(new Error('An unexpected response was received from the server.'))
    render(<SafeRefreshSettler />)
    const { unmount } = mount()
    await fillAndSave()
    expect(await screen.findByRole('alert')).toHaveTextContent(MAYBE_SAVED)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()   // the dialog is still open
    unmount()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejected with the server unreachable: no refresh on close, the connection toast shows', async () => {
    ping.setReachable(false)
    save.mockRejectedValue(new Error('An unexpected response was received from the server.'))
    const { rerender } = mount()
    await fillAndSave()
    expect(await screen.findByRole('alert')).toHaveTextContent(MAYBE_SAVED)
    rerender(<DocumentRecordDialog employeeId="emp-1" documentTypes={[TYPE]} licenseGeneration={NO_GEN} open={false} onOpenChange={() => {}} onSaved={vi.fn()} />)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT rejection shows nothing, deletes nothing, does not refresh', async () => {
    save.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    mount()
    await fillAndSave()
    await waitFor(() => expect(save).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a photo that fails compression shows the fixed sentence, not the thrown text', async () => {
    compress.mockRejectedValue(new Error('createImageBitmap: The source image could not be decoded.'))
    mount()
    fireEvent.change(document.getElementById('doc-file') as HTMLInputElement, {
      target: { files: [new File(['x'], 'scan.heic', { type: 'image/heic' })] },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not process this photo. Try retaking it as JPEG.')
    expect(screen.queryByText(/could not be decoded/)).toBeNull()
  })

  it('success: closes, calls onSaved, one refresh, nothing removed', async () => {
    save.mockResolvedValue({ ok: true, data: { id: 'rec-1' } })
    const { onSaved } = mount()
    await fillAndSave()
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(remove).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('DocumentRecordDialog — type select while editing', () => {
  const NBI = TYPE
  const DRUG: DocumentType = { ...TYPE, id: 't2', key: 'drug_test', label: 'Drug test' }
  const LESC: DocumentType = { ...TYPE, id: 't3', key: 'security_license', label: 'Security License' }
  const record = (over: Partial<import('@/lib/employees/documents').DocumentRecord> = {}): import('@/lib/employees/documents').DocumentRecord => ({
    id: 'rec-1', employee_id: 'emp-1', document_type_id: 't1', document_number: null, issue_date: null, expiry_date: null,
    file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null, pending_renewal_id: null, ...over,
  })
  const edit = (rec: ReturnType<typeof record>) =>
    render(<DocumentRecordDialog employeeId="emp-1" documentTypes={[NBI, DRUG, LESC]} licenseGeneration={NO_GEN} record={rec} open onOpenChange={() => {}} />)
  const select = () => document.getElementById('doc-type') as HTMLSelectElement
  const optionLabels = () => Array.from(select().options).map((o) => o.textContent)

  it('editing an ordinary record: the select is enabled, no hint, Security License is not offered', () => {
    edit(record())
    expect(select()).not.toBeDisabled()
    expect(select()).not.toHaveAttribute('aria-describedby')
    expect(optionLabels()).toContain('Drug test')
    expect(optionLabels()).not.toContain('Security License')
    expect(screen.queryByText(/Type is locked/)).toBeNull()
  })

  it('a changed type is what gets saved', async () => {
    save.mockResolvedValue({ ok: true, data: { id: 'rec-1' } })
    edit(record())
    fireEvent.change(select(), { target: { value: 't2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'rec-1', documentTypeId: 't2' })))
  })

  it('a record awaiting a renewal review: the select is disabled and the hint is linked to it', () => {
    edit(record({ pending_renewal_id: 'sub-1' }))
    expect(select()).toBeDisabled()
    const hint = screen.getByText('Type is locked while a renewal awaits review.')
    expect(select().getAttribute('aria-describedby')).toBe(hint.id)
  })

  it('a Security License record: the select is disabled with its own hint and the option stays', () => {
    edit(record({ document_type_id: 't3' }))
    expect(select()).toBeDisabled()
    const hint = screen.getByText("Security License records can't change type here.")
    expect(select().getAttribute('aria-describedby')).toBe(hint.id)
    expect(optionLabels()).toContain('Security License')
  })

  it('Add mode is unchanged: enabled, no hint, every active type offered', () => {
    render(<DocumentRecordDialog employeeId="emp-1" documentTypes={[NBI, DRUG, LESC]} licenseGeneration={NO_GEN} open onOpenChange={() => {}} />)
    expect(select()).not.toBeDisabled()
    expect(select()).not.toHaveAttribute('aria-describedby')
    expect(optionLabels()).toContain('Security License')
  })
})

describe('DocumentRecordDialog — Security License expiry sync (hint and save inputs)', () => {
  const NBI = TYPE
  const LESC: DocumentType = { ...TYPE, id: 't3', key: 'security_license', label: 'Security License' }
  type Rec = import('@/lib/employees/documents').DocumentRecord
  const record = (over: Partial<Rec> = {}): Rec => ({
    id: 'rec-1', employee_id: 'emp-1', document_type_id: 't3', document_number: 'L-1', issue_date: null, expiry_date: null,
    file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null, pending_renewal_id: null, ...over,
  })
  type Lic = { known: true; value: string | null } | { known: false }
  type Gen = { known: true; value: string | null } | { known: false }
  const open = (opts: { record?: Rec; licenseExpiry?: Lic; licenseGeneration?: Gen } = {}) =>
    render(
      <DocumentRecordDialog
        employeeId="emp-1" documentTypes={[NBI, LESC]} open onOpenChange={() => {}}
        record={opts.record} licenseExpiry={opts.licenseExpiry} licenseGeneration={opts.licenseGeneration ?? NO_GEN}
      />,
    )
  const select = () => document.getElementById('doc-type') as HTMLSelectElement
  const expiry = () => document.getElementById('doc-expiry') as HTMLInputElement
  const hint = () => screen.queryByText(/also updates the licence expiry used by the expiry lists/)
  const save$ = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }))

  beforeEach(() => { save.mockResolvedValue({ ok: true, data: { id: 'rec-1' } }) })

  it('known licence on file: the hint names the date (PHT format) and is linked to the expiry field', () => {
    open({ record: record(), licenseExpiry: { known: true, value: '2027-03-15' } })
    const h = hint()!
    expect(h).toHaveTextContent(
      'Saving a new expiry date here also updates the licence expiry used by the expiry lists (on file: March 15, 2027). Clearing the date leaves the licence as is.',
    )
    expect(expiry().getAttribute('aria-describedby')).toBe(h.id)
  })

  it('known, no licence on file: says "on file: none"', () => {
    open({ record: record(), licenseExpiry: { known: true, value: null } })
    expect(hint()).toHaveTextContent(
      'Saving a new expiry date here also updates the licence expiry used by the expiry lists (on file: none). Clearing the date leaves the licence as is.',
    )
  })

  it('unknown licence (or no prop): no "on file" claim at all', () => {
    const { unmount } = open({ record: record(), licenseExpiry: { known: false } })
    expect(hint()).toHaveTextContent(
      'Saving a new expiry date here also updates the licence expiry used by the expiry lists. Clearing the date leaves the licence as is.',
    )
    expect(hint()!.textContent).not.toMatch(/on file/)
    unmount()
    open({ record: record() })
    expect(hint()!.textContent).not.toMatch(/on file/)
  })

  it('no hint for another type, and none until Security License is selected in Add mode', () => {
    const { unmount } = open({ record: record({ document_type_id: 't1' }), licenseExpiry: { known: true, value: '2027-03-15' } })
    expect(hint()).toBeNull()
    expect(expiry()).not.toHaveAttribute('aria-describedby')
    unmount()
    open({ licenseExpiry: { known: true, value: '2027-03-15' } })
    expect(hint()).toBeNull()
    fireEvent.change(select(), { target: { value: 't3' } })
    expect(hint()).not.toBeNull()
    fireEvent.change(select(), { target: { value: 't1' } })
    expect(hint()).toBeNull()
  })

  it('editing a record with an expiry: originalExpiry is the record date; the licence baseline is sent when known', async () => {
    open({ record: record({ expiry_date: '2026-12-01' }), licenseExpiry: { known: true, value: '2027-03-15' } })
    fireEvent.change(expiry(), { target: { value: '2028-01-01' } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0]).toMatchObject({
      id: 'rec-1', expiryDate: '2028-01-01', originalExpiry: '2026-12-01', expectedLicenseExpiry: '2027-03-15',
    })
  })

  it('a record with no expiry: originalExpiry is null (not ""), and a blank input still sends expiryDate null', async () => {
    open({ record: record({ expiry_date: null }), licenseExpiry: { known: true, value: null } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    const arg = save.mock.calls[0][0]
    expect(arg.originalExpiry).toBeNull()
    expect(arg.expiryDate).toBeNull()
    // a licence "none on file" is a real baseline (null), not an absent one
    expect('expectedLicenseExpiry' in arg).toBe(true)
    expect(arg.expectedLicenseExpiry).toBeNull()
  })

  it('baselines are frozen at open: a refresh while the dialog stays open does not change what a retry sends', async () => {
    const A = '2026-12-01'
    const B = '2027-06-30'
    const props = { employeeId: 'emp-1', documentTypes: [NBI, LESC], licenseGeneration: NO_GEN, open: true, onOpenChange: () => {} }
    const { rerender } = render(
      <DocumentRecordDialog {...props} record={record({ expiry_date: A })} licenseExpiry={{ known: true, value: A }} />,
    )
    // router.refresh() after an uncertain failure: the props now carry the newer stored dates B, the form still shows A.
    rerender(<DocumentRecordDialog {...props} record={record({ expiry_date: B })} licenseExpiry={{ known: true, value: B }} />)
    expect(hint()).toHaveTextContent('(on file: December 1, 2026)')
    fireEvent.change(document.getElementById('doc-number') as HTMLInputElement, { target: { value: 'L-2' } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0]).toMatchObject({
      expiryDate: A, documentNumber: 'L-2', originalExpiry: A, expectedLicenseExpiry: A,
    })
  })

  it('unknown licence: expectedLicenseExpiry is not sent at all; Add mode sends no originalExpiry', async () => {
    const { unmount } = open({ record: record({ expiry_date: '2026-12-01' }), licenseExpiry: { known: false } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect('expectedLicenseExpiry' in save.mock.calls[0][0]).toBe(false)
    expect(save.mock.calls[0][0].originalExpiry).toBe('2026-12-01')
    unmount()
    save.mockClear()
    open({ licenseExpiry: { known: true, value: '2027-03-15' } })
    fireEvent.change(select(), { target: { value: 't3' } })
    fireEvent.change(expiry(), { target: { value: '2028-01-01' } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect('originalExpiry' in save.mock.calls[0][0]).toBe(false)
    expect(save.mock.calls[0][0]).toMatchObject({ expiryDate: '2028-01-01', expectedLicenseExpiry: '2027-03-15' })
  })

  it('originalIssueDate is the issue date the form opened with: an edit sends the record date, a record without one and an Add form send null', async () => {
    const { unmount } = open({ record: record({ issue_date: '2021-10-01', expiry_date: '2026-12-01' }) })
    fireEvent.change(expiry(), { target: { value: '2028-01-01' } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    // the prefilled old issue date is re-sent as the row's issue date; the original beside it is what lets the writer see "unchanged"
    expect(save.mock.calls[0][0]).toMatchObject({ issueDate: '2021-10-01', originalIssueDate: '2021-10-01' })
    unmount()
    save.mockClear()
    const second = open({ record: record({ issue_date: null, expiry_date: '2026-12-01' }) })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0].originalIssueDate).toBeNull()
    second.unmount()
    save.mockClear()
    open({})
    fireEvent.change(select(), { target: { value: 't3' } })
    fireEvent.change(expiry(), { target: { value: '2028-01-01' } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect('originalIssueDate' in save.mock.calls[0][0]).toBe(true)
    expect(save.mock.calls[0][0].originalIssueDate).toBeNull()
  })

  it('originalIssueDate is frozen at open: a refresh that moves the record issue date mid-edit does not move it (Codex recheck P1)', async () => {
    const props = { employeeId: 'emp-1', documentTypes: [NBI, LESC], licenseGeneration: NO_GEN, open: true, onOpenChange: () => {} }
    const { rerender } = render(<DocumentRecordDialog {...props} record={record({ issue_date: '2021-10-01', expiry_date: '2026-12-01' })} />)
    // another admin cleared the issue date and a router.refresh() repainted the props; the form still shows the prefilled 2021-10-01
    rerender(<DocumentRecordDialog {...props} record={record({ issue_date: null, expiry_date: '2026-12-01' })} />)
    fireEvent.change(expiry(), { target: { value: '2031-12-10' } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0]).toMatchObject({ issueDate: '2021-10-01', originalIssueDate: '2021-10-01', expiryDate: '2031-12-10' })
  })

  // #1869 / #1871: the licence version the editor saw is frozen at open and forwarded to the action (which sends the writer's
  // seen_license_generation only for a Security License save that writes a file).
  it('licenseGeneration is frozen at open: a prop that moves while the dialog stays open does not change what a save sends', async () => {
    const G1 = '11111111-1111-4111-8111-111111111111'
    const G2 = '22222222-2222-4222-8222-222222222222'
    const props = { employeeId: 'emp-1', documentTypes: [NBI, LESC], open: true, onOpenChange: () => {} }
    const { rerender } = render(<DocumentRecordDialog {...props} record={record({ expiry_date: '2026-12-01' })} licenseGeneration={{ known: true, value: G1 }} />)
    // router.refresh() after an uncertain failure: the props now carry the NEWER licence token, the editor still saw G1.
    rerender(<DocumentRecordDialog {...props} record={record({ expiry_date: '2026-12-01' })} licenseGeneration={{ known: true, value: G2 }} />)
    fireEvent.change(document.getElementById('doc-number') as HTMLInputElement, { target: { value: 'L-2' } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0].seenLicenseGeneration).toBe(G1)
  })

  it('a known token is forwarded (null = no licence when opened, still a real value); an unknown one sends no key', async () => {
    const G1 = '11111111-1111-4111-8111-111111111111'
    const first = open({ record: record({ expiry_date: '2026-12-01' }), licenseGeneration: { known: true, value: G1 } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0].seenLicenseGeneration).toBe(G1)
    first.unmount(); save.mockClear()
    const second = open({ record: record({ expiry_date: '2026-12-01' }), licenseGeneration: { known: true, value: null } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect('seenLicenseGeneration' in save.mock.calls[0][0]).toBe(true)
    expect(save.mock.calls[0][0].seenLicenseGeneration).toBeNull()
    second.unmount(); save.mockClear()
    open({ record: record({ expiry_date: '2026-12-01' }), licenseGeneration: { known: false } })
    save$()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect('seenLicenseGeneration' in save.mock.calls[0][0]).toBe(false)
  })
})

describe('DocumentRecordDialog — resignation letter (#2607)', () => {
  const LETTER: DocumentType = { ...TYPE, id: 'tl', key: 'resignation_letter', label: 'Resignation letter', default_validity_months: null, is_required: false }
  const mountLetter = (record?: Record<string, unknown>) => render(
    <DocumentRecordDialog employeeId="emp-1" documentTypes={[TYPE, LETTER]} licenseGeneration={NO_GEN} open onOpenChange={() => {}} onSaved={vi.fn()} {...(record ? { record: record as never } : {})} />,
  )
  it('relabels the dates ("Date filed" / "Last working day") and refuses a save without the last working day', async () => {
    mountLetter()
    fireEvent.change(document.getElementById('doc-type') as HTMLSelectElement, { target: { value: 'tl' } })
    expect(screen.getByText('Date filed')).toBeTruthy()
    expect(screen.getByText('Last working day')).toBeTruthy()
    expect((document.getElementById('doc-expiry') as HTMLInputElement).required).toBe(true)
    fireEvent.submit(document.querySelector('form') as HTMLFormElement)
    expect(await screen.findByText('Enter the last working day.')).toBeTruthy()
    expect(save).not.toHaveBeenCalled()
  })
  it('an ordinary type keeps "Issue date" / "Expiry date"', () => {
    mountLetter()
    fireEvent.change(document.getElementById('doc-type') as HTMLSelectElement, { target: { value: 't1' } })
    expect(screen.getByText('Expiry date')).toBeTruthy()
    expect(screen.queryByText('Last working day')).toBeNull()
  })
  it('a letter edit sends the liveness the dialog opened with, so a rehire since misses the save', async () => {
    mountLetter({ id: 'r1', employee_id: 'emp-1', document_type_id: 'tl', document_number: null, issue_date: null, expiry_date: '2026-12-01', file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null, letter_live: true })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalled())
    expect(save.mock.calls[0][0]).toMatchObject({ id: 'r1', expectedLetterLive: true })
  })
  it('R2-B3: a stored letter whose liveness could not be read does not save (reload), so the stale-edit check is never silently off', async () => {
    mountLetter({ id: 'r1', employee_id: 'emp-1', document_type_id: 'tl', document_number: null, issue_date: null, expiry_date: '2026-12-01', file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/reload/i)).toBeTruthy()
    expect(save).not.toHaveBeenCalled()
  })
  it('#2739: a letter record keeps its type (select locked, hint shown); editing any other record never offers Resignation letter', () => {
    mountLetter({ id: 'r1', employee_id: 'emp-1', document_type_id: 'tl', document_number: null, issue_date: null, expiry_date: '2026-12-01', file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null, letter_live: true })
    const sel = document.getElementById('doc-type') as HTMLSelectElement
    expect(sel).toBeDisabled()
    expect(sel.getAttribute('aria-describedby')).toBe(screen.getByText("A resignation letter can't change type here.").id)
    expect(Array.from(sel.options).map((o) => o.textContent)).toContain('Resignation letter')
  })
  it('#2739: editing an ordinary record does not offer Resignation letter (Add mode still does)', () => {
    mountLetter({ id: 'r2', employee_id: 'emp-1', document_type_id: 't1', document_number: null, issue_date: null, expiry_date: null, file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null })
    expect(Array.from((document.getElementById('doc-type') as HTMLSelectElement).options).map((o) => o.textContent)).not.toContain('Resignation letter')
    cleanup()
    mountLetter()
    expect(Array.from((document.getElementById('doc-type') as HTMLSelectElement).options).map((o) => o.textContent)).toContain('Resignation letter')
  })
  it('a letter from a previous employment says so', () => {
    mountLetter({ id: 'r1', employee_id: 'emp-1', document_type_id: 'tl', document_number: null, issue_date: null, expiry_date: '2026-01-01', file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null, letter_live: false })
    expect(screen.getByText('From a previous employment — enter the new last working day.')).toBeTruthy()
  })
})
