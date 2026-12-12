// @vitest-environment jsdom
// h34 (#2109 sweep): the Guard Request queue's no-provider fallbacks (the inline status pill and the card ⋯ menu, both rendered here WITHOUT a
// QueueOptimisticProvider) and its four bulk actions repaint through useSafeRefresh, never a bare router.refresh(): ok -> one refresh through the
// ping probe; ok with the server unreachable -> no router.refresh; a returned error -> its text, and a refresh only when an earlier rejected
// attempt left one owed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { STORE_CLOSED_CONFIRM_LABEL } from '@/components/movements/StoreClosedRevertDialog'

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  approve: vi.fn(),
  cancel: vi.fn(),
  reassign: vi.fn(),
  target: 'approved',
  bulk: vi.fn(),
  shell: { current: null as null | { renderStatus?: (row: unknown) => React.ReactNode; config: { bulkActions?: { actions: Array<{ label: string; onBulk: (sel: unknown, reason?: string) => Promise<{ ok: boolean; error?: string }> }> }; mobileFields: { actions: (row: unknown) => React.ReactNode } } } },
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '?' }) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
// The shell is heavy and always mounts the provider; capture what the client hands it and render the pill + card menu OUTSIDE any provider.
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { renderStatus?: (row: unknown) => React.ReactNode; config: { mobileFields: { actions: (row: unknown) => React.ReactNode } } } & Record<string, unknown>) => {
    h.shell.current = p as never
    const row = ROW
    return <div>{p.renderStatus?.(row)}{p.config.mobileFields.actions(row)}</div>
  },
}))
// The pill's select: one button that fires the same call the real menu does (pending -> approved) and reports a returned error like it does.
vi.mock('@/components/admin/queue-page/StatusInlineSelect', () => ({
  default: (p: { rowId: string; current: string; onTransition: (id: string, from: string, to: string) => Promise<{ ok: boolean; error?: string }>; onError?: (m: string) => void }) => (
    <button onClick={async () => { const r = await p.onTransition(p.rowId, p.current, h.target); if (!r.ok && r.error) p.onError?.(r.error) }}>pill</button>
  ),
}))
vi.mock('../GuardRequestRowActions', () => ({
  default: (p: { row: { id: string; status: string }; dispatch: (id: string, from: string, to: string) => void }) => (
    <button onClick={() => p.dispatch(p.row.id, p.row.status, 'approved')}>menu</button>
  ),
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('../export-actions', () => ({ exportGuardRequestRows: vi.fn() }))
vi.mock('../actions', () => ({
  approveRequest: (...a: unknown[]) => h.approve(...a),
  flagRequest: vi.fn(), unflagRequest: vi.fn(),
  bulkTransitionRequests: (...a: unknown[]) => h.bulk(...a),
}))
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: (...a: unknown[]) => h.cancel(...a), unapproveRequest: vi.fn() }))
vi.mock('@/lib/guard-requests/revert-reassign-actions', () => ({ revertRequestAndReassign: (...a: unknown[]) => h.reassign(...a) }))
// The "Reassign to an open store" picker: one button that picks an open store.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
}))

import GuardRequestClient from '../GuardRequestClient'
import { REQUEST_STATUS_TAXONOMY } from '../guard-request-config'

const ROW = { id: 'r1', status: 'pending', request_type: 'add', approval_snapshot: { start_date: '2030-01-01', end_date: null, reason: null } }
const SELECTION = { mode: 'ids' as const, ids: ['r1'] }

function mount() {
  return render(
    <GuardRequestClient
      sections={[{ taxonomy: REQUEST_STATUS_TAXONOMY[0], rows: [ROW as never], totalRows: 1, page: 1, perPage: 10 }]}
      metrics={[]} initialQ="" initialType={null} initialDetachment={null} perPage={10} exportParams={{}} sortRaw={null} canEdit
    />,
  )
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  h.refresh.mockReset(); h.approve.mockReset(); h.bulk.mockReset(); h.cancel.mockReset(); h.reassign.mockReset(); h.target = 'approved'; vi.clearAllMocks()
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
const clickMenu = () => fireEvent.click(screen.getByText('menu'))

describe('GuardRequestClient inline status pill without a provider', () => {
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
    h.approve.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); clickPill()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied by server', { duration: 5000 }))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error toasts AND refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.approve.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); clickPill()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied by server', { duration: 5000 }))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('GuardRequestClient card menu without a provider', () => {
  it('ok: refreshes through the probe', async () => {
    h.approve.mockResolvedValue({ ok: true })
    mount(); clickMenu()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.approve.mockResolvedValue({ ok: true })
    mount(); clickMenu()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error toasts and does not refresh when nothing is owed', async () => {
    h.approve.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); clickMenu()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied by server', { duration: 5000 }))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error toasts AND refreshes once when a refresh is owed', async () => {
    await leaveARefreshOwed()
    h.approve.mockResolvedValue({ ok: false, error: 'Denied by server' })
    mount(); clickMenu()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied by server', { duration: 5000 }))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('GuardRequestClient bulk actions', () => {
  const LABELS = ['Approve', 'Flag', 'Cancel', 'Un-flag']
  const run = async (label: string) => {
    const action = h.shell.current!.config.bulkActions!.actions.find((a) => a.label === label)!
    let result!: { ok: boolean; error?: string }
    await act(async () => { result = await action.onBulk(SELECTION, 'because') })
    return result
  }

  it.each(LABELS)('%s ok: refreshes once through the probe', async (label) => {
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }] })
    mount()
    expect(await run(label)).toEqual({ ok: true })
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it.each(LABELS)('%s ok with the server unreachable: no router.refresh', async (label) => {
    ping.setReachable(false)
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }] })
    mount()
    expect(await run(label)).toEqual({ ok: true })
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it.each([['Approve', 'Bulk approve failed — check your connection and try again. It may already be approved.', 'bulk-approve'],
    ['Flag', 'Bulk flag failed — check your connection and try again. It may already be flagged.', 'bulk-flag'],
    ['Cancel', 'Bulk cancel failed — check your connection and try again. It may already be cancelled.', 'bulk-cancel'],
    ['Un-flag', 'Bulk un-flag failed — check your connection and try again. It may already be un-flagged.', 'bulk-unflag']])(
    '%s REJECTED: a fixed sentence (never the exception text), one breadcrumb, one probed refresh', async (label, sentence, crumb) => {
      h.bulk.mockRejectedValue(new Error('Failed to find Server Action'))
      mount()
      expect(await run(label)).toEqual({ ok: false, error: sentence })
      expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', `guard-request:${crumb}`)
      await expectRefreshed(h.refresh, 1)
      await settleProbes()
      expect(h.refresh).toHaveBeenCalledTimes(1)
    })

  it('REJECTED with the server unreachable: the fixed sentence, no router.refresh', async () => {
    ping.setReachable(false)
    h.bulk.mockRejectedValue(new Error('Failed to find Server Action'))
    mount()
    expect((await run('Approve')).error).toMatch(/^Bulk approve failed — check your connection/)
    await expectNotRefreshed(h.refresh)
  })

  it('a signed-out rejection returns the signed-out note and does not refresh', async () => {
    h.bulk.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    mount()
    expect(await run('Approve')).toEqual({ ok: false, error: SIGNED_OUT_NOTE })
    await expectNotRefreshed(h.refresh)
  })

  it('a NEXT_REDIRECT rejection is quiet: no sentence, no breadcrumb, no refresh', async () => {
    h.bulk.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    mount()
    expect(await run('Approve')).toEqual({ ok: false, error: '' })
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error returns its text and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ ok: false, error: 'Not allowed' })
    mount()
    expect(await run('Approve')).toEqual({ ok: false, error: 'Not allowed' })
    await expectNotRefreshed(h.refresh)
  })

  it('a partly failed run returns the failure count and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ ok: true, results: [{ ok: false, error: 'Locked' }] })
    mount()
    expect(await run('Flag')).toEqual({ ok: false, error: '1 of 1 failed: Locked' })
    await expectNotRefreshed(h.refresh)
  })

  describe('mixed results (3 selected)', () => {
    const THREE = { mode: 'ids' as const, ids: ['r1', 'r2', 'r3'] }
    const runThree = async (label: string) => {
      const action = h.shell.current!.config.bulkActions!.actions.find((a) => a.label === label)!
      let result!: { ok: boolean; error?: string }
      await act(async () => { result = await action.onBulk(THREE, 'because') })
      return result
    }

    it.each(LABELS)('%s: one succeeded and two failed repaints once (the succeeded row changed) and still reports the failures', async (label) => {
      h.bulk.mockResolvedValue({ ok: true, results: [{ ok: true }, { ok: false, error: 'Locked' }, { ok: false, error: 'Locked' }] })
      mount()
      expect(await runThree(label)).toEqual({ ok: false, error: '2 of 3 failed: Locked' })
      await expectRefreshed(h.refresh, 1)
      await settleProbes()
      expect(h.refresh).toHaveBeenCalledTimes(1)
    })

    it.each(LABELS)('%s: all three failed and nothing owed does not refresh', async (label) => {
      h.bulk.mockResolvedValue({ ok: true, results: [{ ok: false, error: 'Locked' }, { ok: false, error: 'Locked' }, { ok: false, error: 'Locked' }] })
      mount()
      expect(await runThree(label)).toEqual({ ok: false, error: '3 of 3 failed: Locked' })
      await expectNotRefreshed(h.refresh)
    })
  })

  it('a returned error refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.bulk.mockResolvedValue({ ok: false, error: 'Not allowed' })
    mount()
    expect(await run('Approve')).toEqual({ ok: false, error: 'Not allowed' })
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('GuardRequestClient store-closed confirm ("Restore without a store")', () => {
  const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Aldo' }
  const refuse = { ok: false, error: 'Aldo would go back to Old Store, which closed.', storeClosed: closed }
  async function confirmRestore() {
    h.target = 'cancelled'
    mount(); clickPill()
    await dialog()
    fireEvent.click(await dialogBtn(STORE_CLOSED_CONFIRM_LABEL))
  }

  it('ok re-run: refreshes once through the probe', async () => {
    h.cancel.mockResolvedValueOnce(refuse).mockResolvedValueOnce({ ok: true })
    await confirmRestore()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok re-run with the server unreachable: no router.refresh', async () => {
    h.cancel.mockResolvedValueOnce(refuse).mockResolvedValueOnce({ ok: true })
    ping.setReachable(false)
    await confirmRestore()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error on the re-run toasts and does not refresh when nothing is owed', async () => {
    h.cancel.mockResolvedValueOnce(refuse).mockResolvedValueOnce({ ok: false, error: 'Still refused' })
    await confirmRestore()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Still refused', { duration: 5000 }))
    await expectNotRefreshed(h.refresh)
  })
  // #2435: the licence retry's failure was only toasted, so a store that closed meanwhile was a dead end, and the Reassign dropped the reason.
  describe('a licence reason already given, then the store is closed', () => {
    const licence = { ok: false, error: 'Licence expired on 5 Mar 2026', licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride: true, unprovable: false } }
    async function giveReasonThenMeetClosedStore() {
      h.target = 'cancelled'
      h.cancel.mockResolvedValueOnce(licence).mockResolvedValueOnce(refuse)
      mount(); clickPill()
      fireEvent.change(await screen.findByLabelText('Reason for override'), { target: { value: 'approved by ops' } })
      fireEvent.click(await dialogBtn('Complete with this reason'))
      await waitFor(() => expect(h.cancel).toHaveBeenCalledTimes(2))
      expect(h.cancel.mock.calls[1][0]).toMatchObject({ licenceOverrideReason: 'approved by ops' })
      // The store prompt replaced the licence box through a queue advance: it ignores input for QUEUE_ADVANCE_SETTLE_MS.
      await dialog()
      await waitFor(async () => expect(await dialogBtn(STORE_CLOSED_CONFIRM_LABEL)).not.toHaveAttribute('aria-disabled', 'true'), { timeout: 2500 })
    }

    it('Restore without a store re-sends the cancel WITH the reason; no second licence box', async () => {
      h.cancel.mockResolvedValue({ ok: true })
      await giveReasonThenMeetClosedStore()
      fireEvent.click(await dialogBtn(STORE_CLOSED_CONFIRM_LABEL))
      await waitFor(() => expect(h.cancel).toHaveBeenCalledTimes(3))
      expect(h.cancel.mock.calls[2][0]).toMatchObject({ confirmClosedStore: true, licenceOverrideReason: 'approved by ops' })
      expect(screen.queryByLabelText('Reason for override')).toBeNull()
    })

    it('Reassign to an open store sends the reason too; no second licence box', async () => {
      h.reassign.mockResolvedValue({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
      await giveReasonThenMeetClosedStore()
      fireEvent.click(await dialogBtn('Reassign to an open store'))
      fireEvent.click(await screen.findByText('pick Open Mall'))
      fireEvent.click(await dialogBtn('Put back and reassign'))
      await waitFor(() => expect(h.reassign).toHaveBeenCalledTimes(1))
      expect(h.reassign).toHaveBeenCalledWith(expect.objectContaining({ request_id: 'r1', kind: 'cancel', detachmentId: 'd-open', licenceOverrideReason: 'approved by ops' }))
      expect(screen.queryByLabelText('Reason for override')).toBeNull()
    })
  })
})
