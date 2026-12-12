import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

// #2435 item 4. Failure caught: on the shared-prompt surfaces the store-confirm retry (and the Reassign) ran WITHOUT the licence reason the editor
// had already typed (licence step first, then the store closes), so the editor was asked for the reason twice.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/lib/ui/safe-refresh', () => ({ noteServerReached: () => false, useSafeRefresh: () => vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-request/actions', () => ({ approveRequest: vi.fn(), flagRequest: vi.fn(), unflagRequest: vi.fn() }))
const cancelRequest = vi.fn()
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: (...a: unknown[]) => cancelRequest(...a), unapproveRequest: vi.fn() }))
const runRevertReassign = vi.fn()
vi.mock('../revert-reassign-announce', () => ({ runRevertReassign: (...a: unknown[]) => runRevertReassign(...a) }))
const intercept = vi.fn()
vi.mock('@/components/movements/StoreClosedRevertDialog', () => ({
  announceFollowUp: vi.fn(),
  announceConfirmedRestore: vi.fn(),
  useStoreClosedPrompt: () => ({ intercept, refresh: vi.fn(), dialog: null }),
}))

import { useRequestStatusDispatch } from '../use-request-status-dispatch'

const row = { id: 'req-1', status: 'approved', approval_snapshot: null } as never

beforeEach(() => {
  vi.clearAllMocks()
  intercept.mockReturnValue({ ok: false, error: '', suppressErrorToast: true })
  vi.spyOn(window, 'prompt').mockReturnValue('')
})

describe('useRequestStatusDispatch: a licence reason already given survives the store question', () => {
  it('the store-confirm retry and the Reassign both carry the reason typed at the licence step', async () => {
    cancelRequest
      .mockResolvedValueOnce({ ok: false, error: 'licence', licenceBlocked: { unprovable: true, state: 'expired', date: null, canOverride: true } })
      .mockResolvedValueOnce({ ok: false, error: 'store closed', storeClosed: { kind: 'revert', canConfirm: true } })
      .mockResolvedValue({ ok: true, data: { id: 'req-1' } })
    const { result } = renderHook(() => useRequestStatusDispatch(row))
    await act(async () => { await result.current.dispatch('cancelled') })
    // intercept(result, storeConfirm, reassign, licenceRetry): the licence retry re-runs with the reason, which then meets the closed store.
    const licenceRetry = intercept.mock.calls[0][3] as (r: string) => Promise<void>
    await act(async () => { await licenceRetry('approved by ops') })
    expect(cancelRequest.mock.calls[1][0]).toMatchObject({ licenceOverrideReason: 'approved by ops' })
    const [, storeConfirm, reassign] = intercept.mock.calls[1] as [unknown, () => Promise<void>, (id: string) => void]
    await act(async () => { await storeConfirm() })
    expect(cancelRequest.mock.calls[2][0]).toMatchObject({ confirmClosedStore: true, licenceOverrideReason: 'approved by ops' })
    reassign('d-open')
    expect(runRevertReassign).toHaveBeenCalledWith(
      expect.objectContaining({ request_id: 'req-1', kind: 'cancel', detachmentId: 'd-open', licenceOverrideReason: 'approved by ops' }),
      expect.any(Function),
      intercept,
    )
  })

  // R4-B1: the dialog was built from the movement the FIRST refusal named; every retry and the Reassign must carry it, not re-read the request's current one.
  it('R4-B1: the movement the first refusal named rides the licence retry, the store confirm and the Reassign', async () => {
    cancelRequest
      .mockResolvedValueOnce({ ok: false, error: 'licence', movementId: 'mv-A', licenceBlocked: { unprovable: true, state: 'expired', date: null, canOverride: true } })
      .mockResolvedValueOnce({ ok: false, error: 'store closed', movementId: 'mv-A', storeClosed: { kind: 'revert', canConfirm: true } })
      .mockResolvedValue({ ok: true, data: { id: 'req-1' } })
    const { result } = renderHook(() => useRequestStatusDispatch(row))
    await act(async () => { await result.current.dispatch('cancelled') })
    const licenceRetry = intercept.mock.calls[0][3] as (r: string) => Promise<void>
    await act(async () => { await licenceRetry('approved by ops') })
    expect(cancelRequest.mock.calls[1][0]).toMatchObject({ expectedMovementId: 'mv-A' })
    const [, storeConfirm, reassign] = intercept.mock.calls[1] as [unknown, () => Promise<void>, (id: string) => void]
    await act(async () => { await storeConfirm() })
    expect(cancelRequest.mock.calls[2][0]).toMatchObject({ confirmClosedStore: true, expectedMovementId: 'mv-A' })
    reassign('d-open')
    expect(runRevertReassign).toHaveBeenCalledWith(expect.objectContaining({ expectedMovementId: 'mv-A' }), expect.any(Function), intercept)
  })
})
