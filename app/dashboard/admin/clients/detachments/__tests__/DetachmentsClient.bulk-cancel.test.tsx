// Cancelling a consumer bulk dialog must resolve the shell's promise with { ok: true, cancelled: true }
// so BulkActionBar keeps the selection (an { ok: true, applied: 0 } would clear it).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { runBulkUndo } from '../bulk-undo'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE, isSignedOutRejection } from '@/lib/auth/signed-out'
import type { BulkAction, QueuePageConfig } from '@/components/admin/queue-page/types'
import type { BulkSelection, BulkResult } from '@/components/admin/queue-page/bulk-selection'

const captured: { config: QueuePageConfig<never> | null } = { config: null }
const routerRefresh = vi.hoisted(() => vi.fn())
const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: routerRefresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/clients/detachments',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '#' }) }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-08' }))
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { config: QueuePageConfig<never> }) => { captured.config = p.config; return null },
}))
vi.mock('../DetachmentExpandedPanel', () => ({ default: () => null }))
vi.mock('../DetachmentSecondaryFilters', () => ({ default: () => null }))
vi.mock('../map/MapView.dynamic', () => ({ MapViewDynamic: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('../export-actions', () => ({ exportDetachmentRows: vi.fn() }))
vi.mock('../bulk-undo', () => ({ runBulkUndo: vi.fn() }))
vi.mock('../bulk-actions', () => ({
  bulkUpdateDetachmentStatus: vi.fn(),
  bulkSetDetachmentMinYears: vi.fn(),
  countDatedTerminated: vi.fn(async () => 0),
  recountDetachmentFilter: vi.fn(async () => 2),
  recountDetachmentSelection: vi.fn(async () => 2),
}))

import DetachmentsClient from '../DetachmentsClient'
import { clearPinCache, getPinCache, pinCacheEpoch, setPinCache } from '../map/pin-cache'
import { recountDetachmentSelection, bulkSetDetachmentMinYears, bulkUpdateDetachmentStatus } from '../bulk-actions'

const props = {
  sections: [], perPage: 25, canEdit: true, filter: {}, clientNames: {}, groupNames: {}, activeFilters: [],
  totalMatching: 2, grandTotal: 2, areas: [], cities: [], clients: [], areaCounts: {}, cityCounts: {}, companyCounts: {}, groups: [], groupCounts: {},
  pinnedCount: 0, showMySites: false, exportParams: {}, exportFilename: 'x', exportColumns: [], sortRaw: null,
  accessibleLenses: [], heatSections: [],
}
const sel: BulkSelection = { mode: 'ids', ids: ['a', 'b'] }

function action(label: string): BulkAction {
  const a = captured.config?.bulkActions?.actions.find((x) => x.label === label)
  if (!a) throw new Error(`no bulk action ${label}`)
  return a
}

describe('DetachmentsClient: a bulk dialog\'s Cancel keeps the selection', () => {
  beforeEach(() => { captured.config = null })

  it.each([
    ['→ Terminated', 'Terminate'],
    ['Set min. exp.', 'Set minimum experience'],
  ])('%s: Cancel resolves { ok: true, cancelled: true }', async (label) => {
    render(<DetachmentsClient {...(props as unknown as React.ComponentProps<typeof DetachmentsClient>)} />)
    let settled: BulkResult | null = null
    await act(async () => { void action(label).onBulk(sel).then((r) => { settled = r }) })
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(settled).toEqual({ ok: true, cancelled: true }))
  })

  it('the shell confirm for "Clear min. exp." counts the REAL selection (exclusions included) via recountSelection', async () => {
    render(<DetachmentsClient {...(props as unknown as React.ComponentProps<typeof DetachmentsClient>)} />)
    const real: BulkSelection = { mode: 'filter', filter: {}, excludedIds: ['x'] }
    await captured.config?.bulkActions?.selectAllMatching?.recountSelection?.(real)
    expect(recountDetachmentSelection).toHaveBeenCalledWith(real)
  })
})

describe('DetachmentsClient: the bulk Undo refreshes through the reachability probe', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { captured.config = null; ping = stubPing(); routerRefresh.mockClear(); vi.mocked(runBulkUndo).mockClear(); toast.error.mockClear() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  const runUndoRefresh = async () => {
    render(<DetachmentsClient {...(props as unknown as React.ComponentProps<typeof DetachmentsClient>)} />)
    await act(async () => { captured.config?.bulkActions?.onUndo?.({ token: 'tok', label: 'x' } as never) })
    expect(runBulkUndo).toHaveBeenCalledTimes(1)
    const refreshCb = vi.mocked(runBulkUndo).mock.calls[0][1]
    await act(async () => { refreshCb() })
  }

  it('server reachable: the callback refreshes once', async () => {
    await runUndoRefresh()
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('server unreachable (a rejected undo): no refresh, the connection toast is shown', async () => {
    ping.setReachable(false)
    await runUndoRefresh()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
  })
})

describe('DetachmentsClient: bulk writes repaint through the reachability probe', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => {
    captured.config = null; ping = stubPing(); routerRefresh.mockClear(); breadcrumb.mockClear(); toast.error.mockClear()
    vi.mocked(bulkSetDetachmentMinYears).mockReset(); vi.mocked(bulkUpdateDetachmentStatus).mockReset()
    render(<DetachmentsClient {...(props as unknown as React.ComponentProps<typeof DetachmentsClient>)} />)
  })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  it('Clear min. exp. ok: exactly one refresh, after the probe', async () => {
    vi.mocked(bulkSetDetachmentMinYears).mockResolvedValue({ ok: true, applied: 2 } as BulkResult)
    let r: BulkResult | undefined
    await act(async () => { r = await action('Clear min. exp.').onBulk(sel) })
    expect(r?.ok).toBe(true)
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(routerRefresh).toHaveBeenCalledTimes(1)
  })

  it('a quick status change (→ Operational) ok: exactly one refresh', async () => {
    vi.mocked(bulkUpdateDetachmentStatus).mockResolvedValue({ ok: true, applied: 2 } as BulkResult)
    await act(async () => { await action('→ Operational').onBulk(sel) })
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('ok with the server unreachable: no refresh, the connection toast is shown', async () => {
    ping.setReachable(false)
    vi.mocked(bulkSetDetachmentMinYears).mockResolvedValue({ ok: true, applied: 2 } as BulkResult)
    await act(async () => { await action('Clear min. exp.').onBulk(sel) })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
  })

  it('a returned error refreshes nothing', async () => {
    vi.mocked(bulkSetDetachmentMinYears).mockResolvedValue({ ok: false, error: 'No access.' } as BulkResult)
    let r: BulkResult | undefined
    await act(async () => { r = await action('Clear min. exp.').onBulk(sel) })
    expect(r).toEqual({ ok: false, error: 'No access.' })
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a rejected write leaves a breadcrumb, refreshes once (it may have landed) and rethrows for the bar\'s fixed sentence', async () => {
    vi.mocked(bulkSetDetachmentMinYears).mockRejectedValue(new Error('socket hang up'))
    let thrown: unknown
    await act(async () => { try { await action('Clear min. exp.').onBulk(sel) } catch (e) { thrown = e } })
    expect(thrown).toBeInstanceOf(Error)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:bulk-min-years')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected write with the server unreachable: no refresh, the connection toast is shown', async () => {
    ping.setReachable(false)
    vi.mocked(bulkUpdateDetachmentStatus).mockRejectedValue(new Error('socket hang up'))
    await act(async () => { await action('→ Operational').onBulk(sel).catch(() => undefined) })
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:bulk-status')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
  })
})

describe('DetachmentsClient: a bulk write rejected as signed out / by a redirect', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => {
    captured.config = null; ping = stubPing(); routerRefresh.mockClear(); breadcrumb.mockClear(); toast.error.mockClear()
    vi.mocked(bulkSetDetachmentMinYears).mockReset(); vi.mocked(bulkUpdateDetachmentStatus).mockReset()
    render(<DetachmentsClient {...(props as unknown as React.ComponentProps<typeof DetachmentsClient>)} />)
  })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  // Both sentinel forms (lib/auth/signed-out.ts): the middleware's text/plain 401 and a thrown Error carrying the signed-out digest.
  const SIGNED_OUT = [
    ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
    ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
  ] as const

  it.each(SIGNED_OUT)('Clear min. exp. rejected as signed out (%s): breadcrumb, rethrown, NO refresh even with the server reachable', async (_n, make) => {
    vi.mocked(bulkSetDetachmentMinYears).mockRejectedValue(make())
    let thrown: unknown
    await act(async () => { try { await action('Clear min. exp.').onBulk(sel) } catch (e) { thrown = e } })
    expect(isSignedOutRejection(thrown)).toBe(true)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:bulk-min-years')
    await settleProbes()
    expect(ping.pings()).toBe(0)
    expect(routerRefresh).not.toHaveBeenCalled()
  })

  it.each(SIGNED_OUT)('the min. exp. dialog keeps what was typed and shows the signed-out note, with no refresh (%s)', async (_n, make) => {
    vi.mocked(bulkSetDetachmentMinYears).mockRejectedValue(make())
    await act(async () => { void action('Set min. exp.').onBulk(sel).catch(() => undefined) })
    const input = (await screen.findByLabelText('Minimum years of experience')) as HTMLInputElement
    fireEvent.change(input, { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set min. exp.' }))
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect(input.value).toBe('3')
    await settleProbes()
    expect(ping.pings()).toBe(0)
    expect(routerRefresh).not.toHaveBeenCalled()
  })

  it('the dialog\'s rejection (not signed out) reads "check your connection and try again", never the exception text', async () => {
    vi.mocked(bulkSetDetachmentMinYears).mockRejectedValue(new Error('socket hang up'))
    await act(async () => { void action('Set min. exp.').onBulk(sel).catch(() => undefined) })
    fireEvent.change(await screen.findByLabelText('Minimum years of experience'), { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set min. exp.' }))
    expect(await screen.findByText('Bulk update failed — check your connection and try again.')).toBeTruthy()
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a redirect resolves as a quiet cancelled result: no breadcrumb, no refresh, no error for the bar', async () => {
    vi.mocked(bulkUpdateDetachmentStatus).mockRejectedValue(nextRedirect())
    let r: BulkResult | undefined
    await act(async () => { r = await action('→ Operational').onBulk(sel) })
    expect(r).toEqual({ ok: true, cancelled: true })
    expect(breadcrumb).not.toHaveBeenCalled()
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
  })
})

describe('DetachmentsClient: a server refresh drops the cached map pins', () => {
  afterEach(() => { cleanup(); clearPinCache() })

  it('a refresh that lands while the map is unmounted (table view) leaves no fresh cache entry for the switch back', () => {
    const asProps = (sections: unknown[]) => ({ ...props, sections }) as unknown as React.ComponentProps<typeof DetachmentsClient>
    const first: unknown[] = []
    const view = render(<DetachmentsClient {...asProps(first)} />)
    const empty = { rows: [], terminatedCount: 0, coverageComputedAt: null, driftingIds: [], dataGapIds: [] }
    setPinCache('{}', empty, pinCacheEpoch())
    view.rerender(<DetachmentsClient {...asProps(first)} />) // an unrelated re-render keeps the entry
    expect(getPinCache('{}')).toBeDefined()
    view.rerender(<DetachmentsClient {...asProps([])} />) // the refreshed payload: new section objects
    expect(getPinCache('{}')).toBeUndefined()
  })

  it('the map gets a bumped reload signal only when the sections are replaced (a mounted map reloads its pins)', () => {
    const asProps = (sections: unknown[]) => ({ ...props, sections }) as unknown as React.ComponentProps<typeof DetachmentsClient>
    const signal = () => {
      const el = captured.config?.mapView?.render({ serializedFilter: {} }) as { props: { pinsReloadSignal?: number } }
      return el.props.pinsReloadSignal
    }
    const first: unknown[] = []
    const view = render(<DetachmentsClient {...asProps(first)} />)
    const initial = signal()
    view.rerender(<DetachmentsClient {...asProps(first)} />)
    expect(signal()).toBe(initial)
    view.rerender(<DetachmentsClient {...asProps([])} />)
    expect(signal()).toBe((initial ?? 0) + 1)
  })
})
