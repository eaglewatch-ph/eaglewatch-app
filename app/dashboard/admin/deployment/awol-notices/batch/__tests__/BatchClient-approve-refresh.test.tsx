import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// generateBatchLetters / approveBatch no longer revalidatePath — BatchClient's
// router.refresh() is the ONLY repaint, so it must fire exactly once per click on
// every settled attempt: ok, a returned { ok:false } (an interrupted approval has
// already sent some letters + filed movements), and a REJECTION (generate can throw
// mid-loop after earlier PDFs / storage writes landed).
const { generate, approve, encode, refresh, push } = vi.hoisted(() => ({
  generate: vi.fn(),
  approve: vi.fn(),
  encode: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('next/link', () => ({ default: (p: { href: string; children: React.ReactNode }) => <a href={p.href}>{p.children}</a> }))
vi.mock('../actions', () => ({
  createOrGetBatch: vi.fn(),
  generateBatchLetters: generate,
  approveBatch: approve,
  getSignedLetterUrl: vi.fn(),
  encodeRegistryReceipts: encode,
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

function renderBatch() {
  const props = {
    batchId: 'b-1', weekOf: '2026-09-28', batchStatus: 'draft', dueItems: [due], generatedNotices: [notice],
    postageCount: 0, postageTotal: 0, transmittalPath: null, pendingRbtds: {}, riders: [], ridersDue: 0, canEdit: true,
  } as unknown as React.ComponentProps<typeof BatchClient>
  return render(<BatchClient {...props} />)
}
function renderViewerBatch() {
  const props = {
    batchId: 'b-1', weekOf: '2026-09-28', batchStatus: 'draft', dueItems: [due], generatedNotices: [notice],
    postageCount: 0, postageTotal: 0, transmittalPath: null, pendingRbtds: {}, riders: [], ridersDue: 0, canEdit: false,
  } as unknown as React.ComponentProps<typeof BatchClient>
  return render(<BatchClient {...props} />)
}

const clickGenerate = () => fireEvent.click(screen.getByRole('button', { name: /^Generate 1 Letter$/ }))
async function clickApprove() {
  fireEvent.click(screen.getByRole('button', { name: 'Approve Batch' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Approve batch' }))
}
// Wait until the transition has settled and the primary button is usable again.
const settled = () => waitFor(() => expect(screen.getByRole('button', { name: /^Generate 1 Letter$/ })).toBeEnabled())

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
})
afterEach(() => { cleanup(); resetSafeRefresh() })

describe('BatchClient — one refresh per click, on every settled attempt', () => {
  it('approve returns { ok:false } after a partial send → error shown + refresh ×1', async () => {
    approve.mockResolvedValue({ ok: false, error: 'Interrupted — 3 of 5 sent' })
    renderBatch()
    await clickApprove()
    await waitFor(() => expect(screen.getByText(/Approve failed: Interrupted — 3 of 5 sent/)).toBeTruthy())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('approve ok → refresh ×1', async () => {
    approve.mockResolvedValue({ ok: true, data: { approved: 5, deferred: 0, failed: 0, remailed: 0, disciplineFiled: 0, disciplineFailed: 0 } })
    renderBatch()
    await clickApprove()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(approve).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByText(/^Approved$/)).toBeTruthy())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('approve ok with failures, unknown outcomes and guards off-ramped meanwhile → the owner-confirmed sentences, in this order', async () => {
    approve.mockResolvedValue({ ok: true, data: { approved: 3, deferred: 0, failed: 1, unknownOutcome: 2, offRampedLate: 4, remailed: 0, disciplineFiled: 0, disciplineFailed: 0 } })
    renderBatch()
    await clickApprove()
    const status = await screen.findByText(/^Batch approved — 3 letter/)
    expect(status.textContent).toBe(
      'Batch approved — 3 letter(s) ready to print.' +
      ' 1 could not be sent (movement error) and will re-appear next batch.' +
      ' 2 could not be confirmed (outcome unknown) and are re-checked before the next batch files them.' +
      ' 4 guard(s) returned or were cleared while the batch was being approved; no letter was sent for them.',
    )
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('approve ok with zero unknown / off-ramped counts (or the fields absent) adds neither sentence', async () => {
    approve.mockResolvedValue({ ok: true, data: { approved: 5, deferred: 0, failed: 0, unknownOutcome: 0, offRampedLate: 0, remailed: 0, disciplineFiled: 0, disciplineFailed: 0 } })
    renderBatch()
    await clickApprove()
    const status = await screen.findByText(/^Batch approved — 5 letter/)
    expect(status.textContent).toBe('Batch approved — 5 letter(s) ready to print.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('approve rejects → error shown + refresh ×1', async () => {
    approve.mockRejectedValue(new Error('network drop'))
    renderBatch()
    await clickApprove()
    await waitFor(() => expect(screen.getByText(/Approve failed — check your connection and try again\. Some letters may already be sent\./)).toBeTruthy())
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('approve rejects with the server unreachable → no refresh, the connection toast is shown, the failure text stays', async () => {
    ping.setReachable(false)
    approve.mockRejectedValue(new Error('network drop'))
    renderBatch()
    await clickApprove()
    await waitFor(() => expect(screen.getByText(/Approve failed — check your connection and try again\. Some letters may already be sent\./)).toBeTruthy())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/Approve failed — check your connection and try again\. Some letters may already be sent\./)).toBeTruthy()
  })

  it('generate ok → refresh ×1', async () => {
    generate.mockResolvedValue({ ok: true, data: { generated: 1, riders: 0, failed: [] } })
    renderBatch()
    clickGenerate()
    await waitFor(() => expect(screen.getByText('Generated 1 letters.')).toBeTruthy())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('generate returns { ok:false } → error shown + refresh ×1', async () => {
    generate.mockResolvedValue({ ok: false, error: 'Batch already approved or printed' })
    renderBatch()
    clickGenerate()
    await waitFor(() => expect(screen.getByText(/Generate failed: Batch already approved or printed/)).toBeTruthy())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('generate rejects mid-loop → error shown + refresh ×1', async () => {
    generate.mockRejectedValue(new Error('storage timeout'))
    renderBatch()
    clickGenerate()
    await waitFor(() => expect(screen.getByText(/Generate failed — check your connection and try again\. Some letters may already be generated\./)).toBeTruthy())
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('generate rejects with the server unreachable → no refresh, the connection toast is shown, the failure text stays', async () => {
    ping.setReachable(false)
    generate.mockRejectedValue(new Error('storage timeout'))
    renderBatch()
    clickGenerate()
    await waitFor(() => expect(screen.getByText(/Generate failed — check your connection and try again\. Some letters may already be generated\./)).toBeTruthy())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/Generate failed — check your connection and try again\. Some letters may already be generated\./)).toBeTruthy()
  })

  describe('generate anyway', () => {
    const partial = { caseId: 'case-1', guardName: 'Guard One', error: 'Partial mailing address', partialAddress: true }
    async function reachGenerateAnyway(retry: () => void) {
      generate.mockResolvedValueOnce({ ok: true, data: { generated: 0, riders: 0, failed: [partial] } })
      retry()
      renderBatch()
      clickGenerate()
      const anyway = await screen.findByRole('button', { name: /^Generate 1 anyway$/ })
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(anyway).toBeEnabled())
      refresh.mockClear()
      fireEvent.click(anyway)
      fireEvent.click(await screen.findByRole('button', { name: 'Generate anyway' }))
    }

    it('ok → refresh ×1', async () => {
      await reachGenerateAnyway(() => generate.mockResolvedValueOnce({ ok: true, data: { generated: 1, riders: 0, failed: [] } }))
      await waitFor(() => expect(generate).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      await settled()
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('rejects → error shown + refresh ×1', async () => {
      await reachGenerateAnyway(() => generate.mockRejectedValueOnce(new Error('storage timeout')))
      await waitFor(() => expect(screen.getByText(/Generate failed — check your connection and try again\. Some letters may already be generated\./)).toBeTruthy())
      await settled()
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    })
  })
})

describe('BatchClient — view-only admin', () => {
  it('shows the batch but no Generate / Approve controls', () => {
    renderViewerBatch()
    expect(screen.getAllByText('Guard One').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /^Generate / })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Approve Batch' })).toBeNull()
  })
})
