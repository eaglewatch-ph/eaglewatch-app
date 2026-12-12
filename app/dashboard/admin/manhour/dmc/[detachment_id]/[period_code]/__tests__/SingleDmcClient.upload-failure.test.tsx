import { webcrypto } from 'node:crypto'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

const compressImage = vi.fn()
vi.mock('@/lib/compress-image', () => ({ compressImage: (...a: unknown[]) => compressImage(...a) }))
const uploadSignedScan = vi.fn()
const generateDmc = vi.fn()
const regenerateDmc = vi.fn()
vi.mock('../../../actions', () => ({
  generateDmc: (...a: unknown[]) => generateDmc(...a), regenerateDmc: (...a: unknown[]) => regenerateDmc(...a), uploadSignedScan: (...a: unknown[]) => uploadSignedScan(...a),
  verifyDmcIntegrity: vi.fn(), sendForDigitalSigning: vi.fn(), previewDmc: vi.fn(), loadDmcAuditEntries: vi.fn(),
  getDmcSignedUrl: vi.fn(), checkDmcDrift: vi.fn(),
}))

import { SIGNED_OUT_NOTE, SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import { SIGNED_SCAN_MSG } from '@/lib/dmc/signed-scan'
import { SingleDmcClient } from '../SingleDmcClient'

const UPLOAD_FAILED = 'Upload failed — check your connection and try again. It may already be uploaded.'
const PROCESS_FAILED = 'Could not process this file. Try a PDF, or retake the photo as JPEG.'

const variant = {
  id: 'doc-1', period_type: 'payroll' as const, pdf_path: 'p.pdf', signed_pdf_path: null, signed_at: null,
  signed_by_name: null, sign_method: null, pdf_url: null as string | null, signed_pdf_url: null,
}
const renderClient = (variants: Array<typeof variant> = [variant]) => render(
  <SingleDmcClient
    detachment={{ id: 'd1', name: 'Det One', client_id: 'c1', dmc_signatory_name: null }}
    client={{ id: 'c1', name: 'Client One', signature_mode: 'paper', dmc_portal_email: null, dmc_portal_signatory_name: null }}
    period={{ code: '2026-09-A', start: '2026-09-01', end: '2026-09-15', status: 'closed' }}
    variants={variants}
    preflight={{ blocking: [], warnings: [], digitalBlocking: [], canGenerate: true, canSendDigital: true }}
    canWrite
    nowMs={0}
  />,
)
const fileInput = () => document.querySelector('input[type="file"]') as HTMLInputElement

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto) // jsdom has no crypto.subtle; the upload hashes the file with it
  ping = stubPing() // the recovery refresh probes /api/public/ping first (useSafeRefresh)
  vi.spyOn(window, 'prompt').mockReturnValueOnce('Juan').mockReturnValueOnce('2026-09-20')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('SingleDmcClient signed-scan processing failure', () => {
  it('a failed image compression shows a fixed sentence, never the thrown text, and uploads nothing', async () => {
    compressImage.mockRejectedValueOnce(new Error('canvas.toBlob returned null at 0x7f'))
    renderClient()
    fireEvent.change(fileInput(), { target: { files: [new File(['x'], 'scan.jpg', { type: 'image/jpeg' })] } })
    expect(await screen.findByText(PROCESS_FAILED)).toBeInTheDocument()
    expect(screen.queryByText(/canvas\.toBlob/)).toBeNull()
    expect(uploadSignedScan).not.toHaveBeenCalled()
  })
})

describe('SingleDmcClient signed-scan retry identity (#2508)', () => {
  // Catches: after a committed upload whose response was lost, picking a DIFFERENT scan that shares the first one's name, size and modified
  // time reused its submission id; the server replayed the first scan, dropped the new file and the admin saw "uploaded".
  it('a retry of the same file reuses the submission id, a different file with the same name, size and time gets a new one', async () => {
    uploadSignedScan.mockRejectedValue(new Error('Failed to fetch'))
    vi.mocked(window.prompt).mockReset().mockReturnValueOnce('Juan').mockReturnValueOnce('2026-09-20').mockReturnValueOnce('Juan').mockReturnValueOnce('2026-09-20').mockReturnValueOnce('Juan').mockReturnValueOnce('2026-09-20')
    const pick = (body: string) => new File([body], 'scan.pdf', { type: 'application/pdf', lastModified: 1_700_000_000_000 })
    renderClient()
    const ids: string[] = []
    for (const body of ['AAAA', 'AAAA', 'BBBB']) {
      fireEvent.change(fileInput(), { target: { files: [pick(body)] } })
      await waitFor(() => expect(uploadSignedScan).toHaveBeenCalledTimes(ids.length + 1))
      ids.push((uploadSignedScan.mock.calls.at(-1)![0] as { clientSubmissionId: string }).clientSubmissionId)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Preview PDF' })).toBeEnabled())
    }
    expect(ids[1]).toBe(ids[0])
    expect(ids[2]).not.toBe(ids[0])
  })
  async function pickAndSettle(file: File, n: number) {
    fireEvent.change(fileInput(), { target: { files: [file] } })
    await waitFor(() => expect(uploadSignedScan).toHaveBeenCalledTimes(n))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview PDF' })).toBeEnabled())
  }
  const idOf = (call: number) => (uploadSignedScan.mock.calls[call]![0] as { clientSubmissionId: string }).clientSubmissionId
  // Catches: after the database answered 'superseded' the form kept that spent id for the same file, signer and date, so re-picking the file to put
  // the restored copy back returned 'superseded' every time until a full page reload.
  it('after a superseded answer, picking the same file again sends a fresh submission id', async () => {
    uploadSignedScan.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce({ ok: false, error: SIGNED_SCAN_MSG.superseded }).mockRejectedValueOnce(new Error('Failed to fetch'))
    const prompt = vi.mocked(window.prompt).mockReset()
    for (let n = 0; n < 3; n++) prompt.mockReturnValueOnce('Juan').mockReturnValueOnce('2026-09-20')
    renderClient()
    for (let n = 1; n <= 3; n++) await pickAndSettle(new File(['AAAA'], 'scan.pdf', { type: 'application/pdf' }), n)
    expect(idOf(1)).toBe(idOf(0))
    expect(idOf(2)).not.toBe(idOf(1))
  })
  // Catches: every pick shrank the photo again; a re-shrink need not reproduce the same bytes, so a lost-response retry under the first id carried a
  // different file hash and the database now refuses that as a different copy. The retry must send the very bytes of the first attempt.
  it('a retry of a photo under the same id sends the same bytes even when a fresh shrink would differ', async () => {
    compressImage.mockImplementation(async () => new Blob([`jpeg-${Math.random()}`], { type: 'image/jpeg' }))
    uploadSignedScan.mockRejectedValue(new Error('Failed to fetch'))
    const prompt = vi.mocked(window.prompt).mockReset()
    for (let n = 0; n < 2; n++) prompt.mockReturnValueOnce('Juan').mockReturnValueOnce('2026-09-20')
    renderClient()
    for (let n = 1; n <= 2; n++) await pickAndSettle(new File(['AAAA'], 'scan.jpg', { type: 'image/jpeg' }), n)
    const sent = uploadSignedScan.mock.calls.map((c) => (c[0] as { fileBase64: string }).fileBase64)
    expect(idOf(1)).toBe(idOf(0))
    expect(sent[1]).toBe(sent[0])
  })
  async function lostThenOther(second: 'refused' | 'lost') {
    uploadSignedScan.mockRejectedValueOnce(new Error('Failed to fetch')) // A: response lost
    if (second === 'refused') uploadSignedScan.mockResolvedValueOnce({ ok: false, error: 'Refused.' })
    else uploadSignedScan.mockRejectedValueOnce(new Error('Failed to fetch'))
    uploadSignedScan.mockRejectedValueOnce(new Error('Failed to fetch'))
    const prompt = vi.mocked(window.prompt).mockReset()
    for (const who of ['Juan', 'Pedro', 'Juan']) prompt.mockReturnValueOnce(who).mockReturnValueOnce('2026-09-20')
    renderClient()
    const ids: string[] = []
    for (let n = 1; n <= 3; n++) {
      fireEvent.change(fileInput(), { target: { files: [new File(['AAAA'], 'scan.pdf', { type: 'application/pdf' })] } })
      await waitFor(() => expect(uploadSignedScan).toHaveBeenCalledTimes(n))
      ids.push((uploadSignedScan.mock.calls.at(-1)![0] as { clientSubmissionId: string }).clientSubmissionId)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Preview PDF' })).toBeEnabled())
    }
    return ids
  }
  // Catches: an in-between attempt with a different signer replaced the single cached id, so retrying with the original signer minted a fresh
  // id (second history row + second notice). The server REFUSED the in-between attempt, so A's own retry must replay A's id.
  it('A lost, B refused by the server, restore A: the original submission id is reused', async () => {
    const ids = await lostThenOther('refused')
    expect(ids[1]).not.toBe(ids[0])
    expect(ids[2]).toBe(ids[0])
  })
  // Catches: an offline B (the request never reached the server) also throws, so dropping A's id on a throw made the restored A mint a fresh id and
  // write a duplicate history / audit row. Every id stays; the database answers 'superseded' if B did commit.
  it('A lost, B throws (offline or lost), restore A: the original submission id is still reused', async () => {
    const ids = await lostThenOther('lost')
    expect(ids[1]).not.toBe(ids[0])
    expect(ids[2]).toBe(ids[0])
  })
})

describe('SingleDmcClient rejected server action (#2348)', () => {
  // Catches: a signed-out admin (middleware answers a plain-text 401, so the action REJECTS) clicks Generate; with no
  // catch in runAction `pending` stayed true, every button stayed disabled until reload, and no error showed.
  it('a rejected generateDmc shows the signed-out note and re-enables the buttons', async () => {
    generateDmc.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    renderClient([])
    fireEvent.click(screen.getByRole('button', { name: 'Generate DMC' }))
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate DMC' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Preview PDF' })).toBeEnabled()
    // Catches: a recovery refresh after a signed-out rejection: a session-less refresh redirects to /login and loses the page.
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  // Catches: the upload runs inside reader.onload, where a rejection was an unhandled promise rejection: the error
  // never showed and `pending` (set before the read) stayed true.
  it('a rejected uploadSignedScan from reader.onload shows an error and clears pending', async () => {
    uploadSignedScan.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderClient()
    fireEvent.change(fileInput(), { target: { files: [new File(['x'], 'scan.pdf', { type: 'application/pdf' })] } })
    expect(await screen.findByText(UPLOAD_FAILED)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Preview PDF' })).toBeEnabled()
    // A rejected WRITE may have landed: the page is re-read once (house rule S), unlike the signed-out case above.
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  // Catches: Regenerate's ok result revalidates only the list path, not this page. After a rejected write whose recovery refresh could
  // not run (server unreachable), the next ok Regenerate must still run the owed refresh, or the page keeps showing the stale document.
  it('an ok Regenerate after a rejected one whose refresh could not run still refreshes the page', async () => {
    ping.setReachable(false)
    regenerateDmc.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce({ ok: true, data: { id: 'doc-2' } })
    renderClient()
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
    await screen.findByText(/Regenerate failed/)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
  // Catches: Refresh URL shares `pending` with the writes (it runs through runAction), so without disabled={pending} a URL refresh that
  // finishes mid-upload clears the flag and re-enables the write controls while the upload is still running (a second write on the same document).
  it('Refresh URL is disabled while an upload is pending and enabled once it settles', async () => {
    let finish!: (r: { ok: true; data: { id: string } }) => void
    uploadSignedScan.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    renderClient([{ ...variant, pdf_url: 'https://example.test/p.pdf' }])
    const refreshUrl = screen.getByRole('button', { name: /Refresh URL/ })
    expect(refreshUrl).toBeEnabled()
    fireEvent.change(fileInput(), { target: { files: [new File(['x'], 'scan.pdf', { type: 'application/pdf' })] } })
    await waitFor(() => expect(uploadSignedScan).toHaveBeenCalledTimes(1))
    expect(refreshUrl).toBeDisabled()
    finish({ ok: true, data: { id: 'doc-1' } })
    await waitFor(() => expect(refreshUrl).toBeEnabled())
  })
})
