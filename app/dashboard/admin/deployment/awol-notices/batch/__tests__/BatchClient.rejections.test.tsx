// @vitest-environment jsdom
// BatchClient: the handlers that had no catch (start batch, save receipts, view letter) settle a rejected call with fixed text, one breadcrumb and one
// probed refresh (none when signed out, nothing for a redirect); an ok save that wrote something is repainted by the server revalidate alone; and the
// batch status / id / generated count follow the authoritative props once a refresh lands (no stale local copy winning).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

const h = vi.hoisted(() => ({
  create: vi.fn(), generate: vi.fn(), approve: vi.fn(), encode: vi.fn(), signed: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn(),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn() }) }))
vi.mock('next/link', () => ({ default: (p: { href: string; children: React.ReactNode }) => <a href={p.href}>{p.children}</a> }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('../actions', () => ({
  createOrGetBatch: h.create, generateBatchLetters: h.generate, approveBatch: h.approve, getSignedLetterUrl: h.signed, encodeRegistryReceipts: h.encode,
}))

import { BatchClient } from '../BatchClient'

const due = {
  caseId: 'case-1', employeeId: 'emp-1', employeeName: 'Guard One', guardCode: 'G-1', contactNumber: null,
  detachmentName: 'Site A', address: '1 Main St', nextSequence: 1, priorNoticeDates: [], isFinalNotice: false,
  missingFields: [], lastDutyDate: '2026-09-01', aoControlNo: null,
}
const notice = {
  noticeId: 'n-1', caseId: 'case-1', pdfPath: 'p/1.pdf', sequence: 1, employeeName: 'Guard One', guardCode: 'G-1',
  detachmentName: 'Site A', addressSnapshot: null, approvedAt: null, dateSent: null, registryReceiptNo: null,
}
const base = {
  batchId: 'b-1', weekOf: '2026-09-28', batchStatus: 'draft', dueItems: [due], generatedNotices: [notice],
  postageCount: 0, postageTotal: 0, transmittalPath: null, pendingRbtds: {}, riders: [], ridersDue: 0, canEdit: true,
}
type Props = React.ComponentProps<typeof BatchClient>
const mk = (over: Record<string, unknown> = {}) => ({ ...base, ...over }) as unknown as Props
const SIGNED_OUT = [
  ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
  ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
] as const

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const START_FAILED = 'Start batch failed — check your connection and try again. It may already be created.'
const SAVE_FAILED = 'Save failed — check your connection and try again. It may already be saved.'
const startButton = () => screen.getByRole('button', { name: /Start This Week's Batch/ })
const saveButton = () => screen.getByRole('button', { name: /Save Receipts/ })
const approvedProps = (over: Record<string, unknown> = {}) => mk({ batchStatus: 'approved', generatedNotices: [{ ...notice, dateSent: '2026-09-29' }], ...over })

describe('BatchClient start batch', () => {
  const noBatch = () => mk({ batchId: null, batchStatus: null, generatedNotices: [] })

  it('a rejection shows the fixed text (never the exception), leaves a breadcrumb and refreshes once through the probe', async () => {
    h.create.mockRejectedValue(new Error('boom: internal detail'))
    render(<BatchClient {...noBatch()} />)
    fireEvent.click(startButton())
    expect(await screen.findByText(START_FAILED)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'awol-batch:create')
    await expectRefreshed(h.refresh, 1)
  })

  it('a rejection with the server unreachable: the text stays, nothing is refreshed, the connection toast is shown', async () => {
    ping.setReachable(false)
    h.create.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<BatchClient {...noBatch()} />)
    fireEvent.click(startButton())
    expect(await screen.findByText(START_FAILED)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await expectNotRefreshed(h.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, no probe, no refresh', async (_n, make) => {
    h.create.mockRejectedValue(make())
    render(<BatchClient {...noBatch()} />)
    fireEvent.click(startButton())
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect shows nothing, records nothing and refreshes nothing', async () => {
    h.create.mockRejectedValue(nextRedirect())
    render(<BatchClient {...noBatch()} />)
    fireEvent.click(startButton())
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(startButton()).toBeEnabled())
    await expectNotRefreshed(h.refresh)
    expect(h.breadcrumb).not.toHaveBeenCalled()
    expect(screen.queryByText(START_FAILED)).toBeNull()
  })

  it('ok: the new batch id is used at once (Generate appears) with no refresh', async () => {
    h.create.mockResolvedValue({ ok: true, data: { batchId: 'b-new', weekOf: '2026-09-28' } })
    render(<BatchClient {...noBatch()} />)
    fireEvent.click(startButton())
    expect(await screen.findByRole('button', { name: /^Generate 1 Letter$/ })).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })
})

describe('BatchClient save receipts', () => {
  const save = () => { render(<BatchClient {...approvedProps()} />); fireEvent.click(saveButton()) }

  it('a rejection shows the fixed text, leaves a breadcrumb and refreshes once; the typed receipt stays', async () => {
    h.encode.mockRejectedValue(new Error('boom: internal detail'))
    render(<BatchClient {...approvedProps()} />)
    const input = screen.getAllByPlaceholderText('e.g. RR-123456789PH')[0] as HTMLInputElement
    fireEvent.change(input, { target: { value: 'RR-1' } })
    fireEvent.click(saveButton())
    expect(await screen.findByText(SAVE_FAILED)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'awol-batch:encode-receipts')
    await expectRefreshed(h.refresh, 1)
    expect(input.value).toBe('RR-1')
  })

  it('a rejection with the server unreachable: nothing is refreshed', async () => {
    ping.setReachable(false)
    h.encode.mockRejectedValue(new TypeError('Failed to fetch'))
    save()
    expect(await screen.findByText(SAVE_FAILED)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, no refresh', async (_n, make) => {
    h.encode.mockRejectedValue(make())
    save()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect shows nothing and refreshes nothing', async () => {
    h.encode.mockRejectedValue(nextRedirect())
    save()
    await waitFor(() => expect(h.encode).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(saveButton()).toBeEnabled())
    await expectNotRefreshed(h.refresh)
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })

  it('ok that saved something: the server revalidated, so NO client refresh (even with the server unreachable)', async () => {
    ping.setReachable(false)
    h.encode.mockResolvedValue({ ok: true, data: { updated: 2, transmittalRegenerated: true } })
    save()
    expect(await screen.findByText(/Saved 2 receipt\(s\)\. Mailing list regenerated\./)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('rejection -> unreachable -> a returned error: the owed refresh runs once', async () => {
    ping.setReachable(false)
    h.encode.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<BatchClient {...approvedProps()} />)
    fireEvent.click(saveButton())
    expect(await screen.findByText(SAVE_FAILED)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await waitFor(() => expect(saveButton()).toBeEnabled())
    ping.setReachable(true)
    h.encode.mockResolvedValueOnce({ ok: false, error: 'Batch must be approved before encoding receipts' })
    fireEvent.click(saveButton())
    expect(await screen.findByText(/Save failed: Batch must be approved/)).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
  })

  it('a no-op ok (nothing to save) refreshes nothing unless one is owed', async () => {
    h.encode.mockResolvedValue({ ok: true, data: { updated: 0, transmittalRegenerated: false } })
    save()
    expect(await screen.findByText('Saved 0 receipt(s).')).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })
})

describe('BatchClient view letter (a read)', () => {
  it('a rejection reads "couldn\'t load", refreshes nothing and never the exception text', async () => {
    h.signed.mockRejectedValue(new Error('boom: internal detail'))
    render(<BatchClient {...mk()} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'View PDF' })[0])
    expect(await screen.findByText("Couldn't load the letter — reload and try again.")).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    await expectNotRefreshed(h.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note', async (_n, make) => {
    h.signed.mockRejectedValue(make())
    render(<BatchClient {...mk()} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'View PDF' })[0])
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
  })
})

describe('BatchClient follows the authoritative props', () => {
  it('a lost approval response: the refresh brings approved props and the screen leaves "draft" (no stale local status)', async () => {
    h.approve.mockRejectedValue(new Error('network drop'))
    const { rerender } = render(<BatchClient {...mk()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve Batch' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Approve batch' }))
    await expectRefreshed(h.refresh, 1)
    expect(screen.getByText('Draft')).toBeTruthy()
    rerender(<BatchClient {...approvedProps({ postageCount: 3, postageTotal: 30 })} />)
    expect(screen.getByText('Approved')).toBeTruthy()
    expect(screen.queryByText('Draft')).toBeNull()
    expect(screen.getByText(/3 letters/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Save Receipts/ })).toBeTruthy()
  })

  it('an approve that returned ok shows APPROVED at once, and printed props then win over it', async () => {
    h.approve.mockResolvedValue({ ok: true, data: { approved: 1, deferred: 0, failed: 0, remailed: 0, disciplineFiled: 0, disciplineFailed: 0 } })
    const { rerender } = render(<BatchClient {...mk()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve Batch' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Approve batch' }))
    expect(await screen.findByText('Approved')).toBeTruthy()
    rerender(<BatchClient {...mk({ batchStatus: 'printed' })} />)
    expect(screen.getByText('Printed')).toBeTruthy()
  })

  it('the locally counted generated letters give way to the server count once a refresh lands', async () => {
    h.generate.mockResolvedValue({ ok: true, data: { generated: 1, riders: 0, failed: [] } })
    const none = mk({ generatedNotices: [] })
    const { rerender } = render(<BatchClient {...none} />)
    expect(screen.getByRole('button', { name: 'Approve Batch' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /^Generate 1 Letter$/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve Batch' })).toBeEnabled())
    // The refresh lands with the server's own list: the notice row exists but its PDF failed, so that is not a generated letter.
    rerender(<BatchClient {...mk({ generatedNotices: [{ ...notice, pdfPath: null }] })} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve Batch' })).toBeDisabled())
    // Once the server list has the letter with its PDF, Approve opens.
    rerender(<BatchClient {...mk({ generatedNotices: [notice] })} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve Batch' })).toBeEnabled())
  })

  it('a notice row without a PDF (a failed generation) does not open Approve; one with a PDF does', () => {
    const { rerender } = render(<BatchClient {...mk({ generatedNotices: [{ ...notice, pdfPath: null }] })} />)
    expect(screen.getByRole('button', { name: 'Approve Batch' })).toBeDisabled()
    rerender(<BatchClient {...mk({ generatedNotices: [notice] })} />)
    expect(screen.getByRole('button', { name: 'Approve Batch' })).toBeEnabled()
    // A notice for a case that is no longer due does not count towards the due letters.
    rerender(<BatchClient {...mk({ generatedNotices: [{ ...notice, caseId: 'case-other' }] })} />)
    expect(screen.getByRole('button', { name: 'Approve Batch' })).toBeDisabled()
  })
})

// Public issue #475: a re-mail that was never mailed must not get a receipt box.
describe('BatchClient receipt rows', () => {
  it('lists a re-mail rider only once it was mailed', () => {
    const rider = { remailId: 'r-1', noticeId: 'n-9', sequence: 1, caseId: 'case-9', guardName: 'Guard Mailed', guardCode: 'G-2', pdfPath: null, registryReceiptNo: null, remailedAt: '2026-09-29' }
    render(<BatchClient {...approvedProps({ riders: [rider, { ...rider, remailId: 'r-2', guardName: 'Guard Unmailed', remailedAt: null }] })} />)
    expect(screen.queryAllByRole('textbox', { name: /Registry receipt number for Guard Mailed/ }).length).toBeGreaterThan(0)
    expect(screen.queryAllByRole('textbox', { name: /Registry receipt number for Guard Unmailed/ })).toEqual([])
  })
})
