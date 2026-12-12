import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
const uploadSaSignedScan = vi.fn()
const compressImage = vi.fn()
vi.mock('@/lib/compress-image', () => ({ compressImage: (...a: unknown[]) => compressImage(...a), DOCUMENT_SCAN_COMPRESSION: {} }))
vi.mock('../actions', () => ({ uploadSaSignedScan: (...a: unknown[]) => uploadSaSignedScan(...a), viewSaSignedScan: vi.fn() }))

import { SIGNED_SCAN_MSG } from '@/lib/dmc/signed-scan'
import { SaSignedScans } from '../SaSignedScans'

const renderForm = () => render(
  <SaSignedScans clientKey={'c1' as never} documentId="doc-1" detachmentId="d1" periodCode="2026-09-A" periodStart="2026-09-01" periodEnd="2026-09-15"
    type={'payroll' as never} today="2026-09-20" due={null} signed={null} scans={[]} />,
)
const sentIds = () => uploadSaSignedScan.mock.calls.map((c) => (c[0] as { clientSubmissionId: string }).clientSubmissionId)

beforeEach(() => {
  stubPing()
  uploadSaSignedScan.mockRejectedValue(new Error('Failed to fetch')) // the upload committed, the response was lost
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

async function submit(n: number) {
  fireEvent.click(screen.getByRole('button', { name: 'Upload signed copy' }))
  await waitFor(() => expect(uploadSaSignedScan).toHaveBeenCalledTimes(n))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Upload signed copy' })).toBeEnabled())
}

describe('SaSignedScans retry identity (#2508)', () => {
  // Catches: after a lost response, a trailing space (or a date changed and put back) minted a fresh submission id for the SAME file, trimmed
  // signer and date; the retry then wrote a second history row and sent a second notice. A real signer or date correction must still get a new id.
  it('a trailing-space or restored-date retry reuses the submission id; a real signer or date correction gets a new one', async () => {
    renderForm()
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [new File(['x'], 'scan.pdf', { type: 'application/pdf' })] } })
    const nameInput = screen.getByLabelText('Signed by'), dateInput = screen.getByLabelText('Date signed')
    fireEvent.change(nameInput, { target: { value: 'Juan' } })
    await submit(1)
    fireEvent.change(nameInput, { target: { value: 'Juan ' } })
    fireEvent.change(dateInput, { target: { value: '2026-09-19' } })
    fireEvent.change(dateInput, { target: { value: '2026-09-20' } })
    await submit(2)
    expect(sentIds()[1]).toBe(sentIds()[0])
    fireEvent.change(nameInput, { target: { value: 'Juana' } })
    await submit(3)
    expect(sentIds()[2]).not.toBe(sentIds()[0])
    fireEvent.change(dateInput, { target: { value: '2026-09-18' } })
    await submit(4)
    expect(sentIds()[3]).not.toBe(sentIds()[2])
  })

  async function lostThenOther(second: 'refused' | 'lost') {
    renderForm()
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [new File(['x'], 'scan.pdf', { type: 'application/pdf' })] } })
    const nameInput = screen.getByLabelText('Signed by')
    fireEvent.change(nameInput, { target: { value: 'Juan' } })
    await submit(1) // A: response lost
    if (second === 'refused') uploadSaSignedScan.mockResolvedValueOnce({ ok: false, error: 'Refused.' })
    fireEvent.change(nameInput, { target: { value: 'Pedro' } })
    await submit(2) // B
    fireEvent.change(nameInput, { target: { value: 'Juan' } })
    await submit(3) // A restored
  }
  // Catches: an in-between attempt with a different signer replaced the single cached id, so restoring the original values minted a fresh one
  // (second history row + second notice). The server REFUSED the in-between attempt, so nothing changed and A's own retry must replay A's id.
  it('A lost, B refused by the server, restore A: the original id is reused', async () => {
    await lostThenOther('refused')
    expect(sentIds()[2]).toBe(sentIds()[0])
    expect(sentIds()[1]).not.toBe(sentIds()[0])
  })
  // Catches: an offline B (the request never reached the server) also throws, so dropping A's id on a throw made the restored A mint a fresh id and
  // write a duplicate history / audit row (and a second admin notice). Every id stays; the database answers 'superseded' if B did commit.
  it('A lost, B throws (offline or lost), restore A: the original id is still reused', async () => {
    await lostThenOther('lost')
    expect(sentIds()[2]).toBe(sentIds()[0])
    expect(sentIds()[1]).not.toBe(sentIds()[0])
  })

  // Catches: after the database answered 'superseded' the form kept that spent id under the same signer and date, so pressing Submit again to put
  // the restored copy back returned 'superseded' every time until a field changed or the file was re-picked.
  it('after a superseded answer the next submit of the same values sends a fresh submission id', async () => {
    renderForm()
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [new File(['x'], 'scan.pdf', { type: 'application/pdf' })] } })
    fireEvent.change(screen.getByLabelText('Signed by'), { target: { value: 'Juan' } })
    await submit(1) // lost
    uploadSaSignedScan.mockResolvedValueOnce({ ok: false, error: SIGNED_SCAN_MSG.superseded })
    await submit(2) // same id, answered superseded
    await submit(3)
    expect(sentIds()[1]).toBe(sentIds()[0])
    expect(sentIds()[2]).not.toBe(sentIds()[1])
  })

  // Catches: every submit shrank the photo again; a re-shrink need not reproduce the same bytes, so a lost-response retry under the first id carried a
  // different file hash and the database now refuses that as a different copy. The retry must send the very bytes of the first attempt.
  it('a retry of a photo under the same id sends the same bytes even when a fresh shrink would differ', async () => {
    compressImage.mockImplementation(async () => new Blob([`jpeg-${Math.random()}`], { type: 'image/jpeg' }))
    renderForm()
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [new File(['x'], 'scan.jpg', { type: 'image/jpeg' })] } })
    fireEvent.change(screen.getByLabelText('Signed by'), { target: { value: 'Juan' } })
    await submit(1)
    await submit(2)
    const sent = uploadSaSignedScan.mock.calls.map((c) => (c[0] as { fileBase64: string }).fileBase64)
    expect(sentIds()[1]).toBe(sentIds()[0])
    expect(sent[1]).toBe(sent[0])
  })
})
