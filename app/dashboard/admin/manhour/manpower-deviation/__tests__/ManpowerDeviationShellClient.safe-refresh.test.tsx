// @vitest-environment jsdom
// h34 (#2109 sweep): the manpower-deviation queue's fallbacks (bulk, large bulk, single review, all rendered WITHOUT a QueueOptimisticProvider)
// repaint through useSafeRefresh, never a bare router.refresh(): ok -> one refresh through the ping probe; ok with the server unreachable -> no
// router.refresh; a returned error -> its text, and a refresh only when an earlier rejected attempt left one owed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

type BulkAction = { label: string; onBulk: (sel: unknown, reason?: string) => Promise<{ ok: boolean; error?: string }> }
const h = vi.hoisted(() => ({
  refresh: vi.fn(), review: vi.fn(), bulk: vi.fn(), alert: vi.fn(),
  shell: { current: null as null | { config: { bulkActions?: { actions: BulkAction[] }; swipeActions?: (row: unknown) => Array<{ id: string; onAct: () => void }> } } },
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/manhour/manpower-deviation/extension',
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../duty-gaps-actions', () => ({
  reviewExtension: (...a: unknown[]) => h.review(...a), reviewUndertime: vi.fn(), reviewUnmanned: vi.fn(),
  bulkReviewExtensions: (...a: unknown[]) => h.bulk(...a), bulkReviewUndertime: vi.fn(), bulkReviewUnmanned: vi.fn(),
}))
// The shell always mounts the provider; capture what the client hands it so its no-provider fallbacks run.
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { config: never }) => { h.shell.current = p; return null },
}))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ SetBreadcrumbs: () => null }))
vi.mock('../BulkConfirmDialog', () => ({
  default: ({ open, mode, onConfirm }: { open: boolean; mode: string; onConfirm: (note: string) => void }) =>
    open ? <button onClick={() => onConfirm('a note')}>{`confirm ${mode}`}</button> : null,
}))
vi.mock('../UrgentDetailSheet', () => ({ default: () => null }))
vi.mock('../ExtensionExpandedPanel', () => ({ default: () => null }))
vi.mock('../UndertimeExpandedPanel', () => ({ default: () => null }))
vi.mock('../UnmannedExpandedPanel', () => ({ default: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

import ManpowerDeviationShellClient from '../ManpowerDeviationShellClient'

const ROW = { id: 'e1', reviewStatus: 'pending', workDate: '2026-10-08', detachmentName: 'Site One', guardName: 'Guard A' }
const SELECTION = (n: number) => ({ mode: 'ids' as const, ids: Array.from({ length: n }, (_, i) => `e${i + 1}`) })

function mount() {
  return render(
    <ManpowerDeviationShellClient
      stream="extension"
      sections={[{ taxonomy: { id: 'pending', label: 'Pending', tone: 'pending' }, rows: [ROW as never], totalRows: 1, page: 1, perPage: 10, prevHref: null, nextHref: null }]}
      searchValue="" detachmentId={null} isAdmin canEdit nowMs={Date.parse('2026-10-09T00:00:00Z')}
      metricsArgs={{ pendingCount: 1, oldestPendingDays: 1, approvedThisWeek: 0 }}
    />,
  )
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  h.refresh.mockReset(); h.review.mockReset(); h.bulk.mockReset(); h.alert.mockReset(); vi.clearAllMocks()
  vi.stubGlobal('alert', h.alert)
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

/** An earlier REJECTED attempt with the server unreachable: the connection-lost toast is up and the online retry armed, so a refresh is owed. */
async function leaveARefreshOwed() {
  ping.setReachable(false)
  const owing = renderHook(() => useSafeRefresh())
  await act(async () => { await owing.result.current({ message: 'unsaved' }) })
  toast.error.mockClear()
  ping.setReachable(true)
}

async function bulkApprove(n: number) {
  const action = h.shell.current!.config.bulkActions!.actions.find((a) => a.label === 'Approve')!
  let result!: { ok: boolean; error?: string }
  await act(async () => { result = await action.onBulk(SELECTION(n), 'because') })
  return result
}

async function singleApprove() {
  await act(async () => { h.shell.current!.config.swipeActions!(ROW).find((a) => a.id === 'approve')!.onAct() })
  fireEvent.click(await screen.findByRole('button', { name: 'confirm single' }))
}

describe('ManpowerDeviationShellClient bulk (up to 5 rows)', () => {
  it('ok: refreshes once through the probe', async () => {
    h.bulk.mockResolvedValue({})
    mount()
    expect(await bulkApprove(2)).toEqual({ ok: true })
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.bulk.mockResolvedValue({})
    mount()
    expect(await bulkApprove(2)).toEqual({ ok: true })
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error returns its text and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ error: 'Locked period' })
    mount()
    expect(await bulkApprove(2)).toEqual({ ok: false, error: 'Locked period' })
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.bulk.mockResolvedValue({ error: 'Locked period' })
    mount()
    expect(await bulkApprove(2)).toEqual({ ok: false, error: 'Locked period' })
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a stale answer returns its text AND refreshes once even though nothing was owed', async () => {
    h.bulk.mockResolvedValue({ error: '1 row(s) are no longer pending — the list has been updated; check the selection and try again.', stale: true })
    mount()
    expect(await bulkApprove(2)).toEqual({ ok: false, error: '1 row(s) are no longer pending — the list has been updated; check the selection and try again.' })
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('ManpowerDeviationShellClient large bulk (more than 5 rows, typed-count confirm)', () => {
  async function confirmLarge() {
    mount()
    expect(await bulkApprove(6)).toEqual({ ok: true }) // opens the second-stage dialog; nothing is sent yet
    expect(h.bulk).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'confirm large' }))
  }

  it('ok: refreshes once through the probe', async () => {
    h.bulk.mockResolvedValue({})
    await confirmLarge()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.bulk.mockResolvedValue({})
    await confirmLarge()
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error alerts its text and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ error: 'Locked period' })
    await confirmLarge()
    await waitFor(() => expect(h.alert).toHaveBeenCalledWith(expect.stringContaining('Locked period')))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error alerts AND refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.bulk.mockResolvedValue({ error: 'Locked period' })
    await confirmLarge()
    await waitFor(() => expect(h.alert).toHaveBeenCalledWith(expect.stringContaining('Locked period')))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a stale answer alerts its text AND refreshes once even though nothing was owed', async () => {
    h.bulk.mockResolvedValue({ error: 'Concurrent change detected — the list has been updated.', stale: true })
    await confirmLarge()
    await waitFor(() => expect(h.alert).toHaveBeenCalledWith(expect.stringContaining('Concurrent change detected')))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('ManpowerDeviationShellClient single review (no provider)', () => {
  it('ok: refreshes once through the probe', async () => {
    h.review.mockResolvedValue({})
    mount(); await singleApprove()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
    expect(h.review).toHaveBeenCalledWith('e1', 'approved', 'a note')
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.review.mockResolvedValue({})
    mount(); await singleApprove()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error alerts its text and does not refresh when nothing is owed', async () => {
    h.review.mockResolvedValue({ error: 'Already decided' })
    mount(); await singleApprove()
    await waitFor(() => expect(h.alert).toHaveBeenCalledWith(expect.stringContaining('Already decided')))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error alerts AND refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.review.mockResolvedValue({ error: 'Already decided' })
    mount(); await singleApprove()
    await waitFor(() => expect(h.alert).toHaveBeenCalledWith(expect.stringContaining('Already decided')))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a stale answer alerts its text AND refreshes once even though nothing was owed', async () => {
    h.review.mockResolvedValue({ error: 'Someone else already reviewed this item — showing its current status.', stale: true })
    mount(); await singleApprove()
    await waitFor(() => expect(h.alert).toHaveBeenCalledWith(expect.stringContaining('Someone else already reviewed this item')))
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})
