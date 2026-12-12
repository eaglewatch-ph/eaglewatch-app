// @vitest-environment jsdom
// h34 (#2109 sweep): the Augmentation queue's no-provider status pill and its bulk Approve repaint through useSafeRefresh, never a bare
// router.refresh(): ok -> one refresh through the ping probe; ok with the server unreachable -> no router.refresh; a returned error -> its text,
// and a refresh only when an earlier rejected attempt left one owed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  approve: vi.fn(),
  bulk: vi.fn(),
  shell: { current: null as null | { renderStatus: (row: unknown) => React.ReactNode; config: { bulkActions?: { actions: Array<{ label: string; onBulk: (sel: unknown) => Promise<{ ok: boolean; error?: string }> }> } } } },
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '?' }) }))
vi.mock('../augmentation-actions', () => ({
  approveAugmentation: (...a: unknown[]) => h.approve(...a),
  rejectAugmentation: vi.fn(), unapproveAugmentation: vi.fn(),
  bulkApproveAugmentation: (...a: unknown[]) => h.bulk(...a),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
// The shell always mounts the provider; capture what the client hands it and render the status pill OUTSIDE any provider.
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { renderStatus: (row: unknown) => React.ReactNode; config: { bulkActions?: never } }) => {
    h.shell.current = p as never
    return <div>{p.renderStatus(ROW)}</div>
  },
}))
// The pill's select: one button that fires the call the real menu does (pending -> active) and reports a returned error like it does.
vi.mock('@/components/admin/queue-page/StatusInlineSelect', () => ({
  default: (p: { rowId: string; current: string; onTransition: (id: string, from: string, to: string) => Promise<{ ok: boolean; error?: string }>; onError?: (m: string) => void }) => (
    <button onClick={async () => { const r = await p.onTransition(p.rowId, p.current, 'active'); if (!r.ok && r.error) p.onError?.(r.error) }}>pill</button>
  ),
}))

import AugmentationQueueClient from '../AugmentationQueueClient'
import { AUGMENTATION_STATUS_TAXONOMY } from '../augmentation-queue-config'

const ROW = { id: 'a1', state: 'pending', report_kind: 'augmentation' }
const SELECTION = { mode: 'ids' as const, ids: ['a1'] }

function mount() {
  return render(
    <AugmentationQueueClient
      sections={[{ taxonomy: AUGMENTATION_STATUS_TAXONOMY[0], rows: [ROW as never], totalRows: 1, page: 1, perPage: 10 }]}
      canEdit initialKind={null} initialDetachment={null} initialFrom={null} initialTo={null} perPage={10}
    />,
  )
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  h.refresh.mockReset(); h.approve.mockReset(); h.bulk.mockReset(); vi.clearAllMocks()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

/** An earlier REJECTED attempt with the server unreachable: the connection-lost toast is up and the online retry armed, so a refresh is owed. */
async function leaveARefreshOwed() {
  ping.setReachable(false)
  const owing = renderHook(() => useSafeRefresh())
  await act(async () => { await owing.result.current({ message: 'unsaved' }) })
  expect(toast.error).toHaveBeenCalledTimes(1)
  toast.error.mockClear()
  ping.setReachable(true)
}

const clickPill = () => fireEvent.click(screen.getByText('pill'))

describe('AugmentationQueueClient inline status pill without a provider', () => {
  it('ok: refreshes through the probe', async () => {
    h.approve.mockResolvedValue({ ok: true })
    mount(); clickPill()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.approve.mockResolvedValue({ ok: true })
    mount(); clickPill()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error toasts and does not refresh when nothing is owed', async () => {
    h.approve.mockResolvedValue({ error: 'Not allowed' })
    mount(); clickPill()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed', { duration: 5000 }))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error toasts AND refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.approve.mockResolvedValue({ error: 'Not allowed' })
    mount(); clickPill()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed', { duration: 5000 }))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('AugmentationQueueClient bulk Approve', () => {
  const run = async () => {
    const action = h.shell.current!.config.bulkActions!.actions.find((a) => a.label === 'Approve')!
    let result!: { ok: boolean; error?: string }
    await act(async () => { result = await action.onBulk(SELECTION) })
    return result
  }

  it('ok: refreshes once through the probe', async () => {
    h.bulk.mockResolvedValue({ results: [{ ok: true }] })
    mount()
    expect(await run()).toEqual({ ok: true })
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.bulk.mockResolvedValue({ results: [{ ok: true }] })
    mount()
    expect(await run()).toEqual({ ok: true })
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('REJECTED: a fixed sentence (never the exception text), one breadcrumb, one probed refresh', async () => {
    h.bulk.mockRejectedValue(new Error('Failed to find Server Action'))
    mount()
    expect(await run()).toEqual({ ok: false, error: 'Bulk approve failed — check your connection and try again. It may already be approved.' })
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'augmentation:bulk-approve')
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('REJECTED with the server unreachable: the fixed sentence, no router.refresh', async () => {
    ping.setReachable(false)
    h.bulk.mockRejectedValue(new Error('Failed to find Server Action'))
    mount()
    expect((await run()).error).toMatch(/^Bulk approve failed — check your connection/)
    await expectNotRefreshed(h.refresh)
  })

  it('a signed-out rejection returns the signed-out note and does not refresh', async () => {
    h.bulk.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    mount()
    expect(await run()).toEqual({ ok: false, error: SIGNED_OUT_NOTE })
    await expectNotRefreshed(h.refresh)
  })

  it('a NEXT_REDIRECT rejection is quiet: no sentence, no breadcrumb, no refresh', async () => {
    h.bulk.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    mount()
    expect(await run()).toEqual({ ok: false, error: '' })
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    await expectNotRefreshed(h.refresh)
  })

  it('a partly failed run returns the failure count and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ results: [{ ok: false, error: 'Not pending' }] })
    mount()
    expect(await run()).toEqual({ ok: false, error: '1 of 1 failed: Not pending' })
    await expectNotRefreshed(h.refresh)
  })

  it('one of three succeeded: repaints once (the succeeded row changed) and still reports the failures', async () => {
    h.bulk.mockResolvedValue({ results: [{ ok: true }, { ok: false, error: 'Not pending' }, { ok: false, error: 'Not pending' }] })
    mount()
    const action = h.shell.current!.config.bulkActions!.actions.find((a) => a.label === 'Approve')!
    let result!: { ok: boolean; error?: string }
    await act(async () => { result = await action.onBulk({ mode: 'ids', ids: ['a1', 'a2', 'a3'] }) })
    expect(result).toEqual({ ok: false, error: '2 of 3 failed: Not pending' })
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('all of three failed and nothing owed: no refresh', async () => {
    h.bulk.mockResolvedValue({ results: [{ ok: false, error: 'Not pending' }, { ok: false, error: 'Not pending' }, { ok: false, error: 'Not pending' }] })
    mount()
    const action = h.shell.current!.config.bulkActions!.actions.find((a) => a.label === 'Approve')!
    let result!: { ok: boolean; error?: string }
    await act(async () => { result = await action.onBulk({ mode: 'ids', ids: ['a1', 'a2', 'a3'] }) })
    expect(result).toEqual({ ok: false, error: '3 of 3 failed: Not pending' })
    await expectNotRefreshed(h.refresh)
  })

  it('a partly failed run refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.bulk.mockResolvedValue({ results: [{ ok: false, error: 'Not pending' }] })
    mount()
    expect(await run()).toEqual({ ok: false, error: '1 of 1 failed: Not pending' })
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})
