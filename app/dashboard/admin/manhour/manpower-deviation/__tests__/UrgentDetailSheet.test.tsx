// @vitest-environment jsdom
// UrgentDetailSheet keeps its row in CLIENT state, so a router refresh never updates it. The review controls ask it to re-read through
// DetailRefetchContext: 'decided' after a success, 'stale' when someone else already reviewed the row (plus an inline notice). The re-read keeps
// the current data on screen (no skeleton), keeps it on a returned error or a rejection, and ignores a result that lands after the sheet closed
// or switched row. A REJECTED initial load ends in a fixed error text, never a skeleton forever and never the caught value's text.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const h = vi.hoisted(() => ({ getExt: vi.fn(), breadcrumb: vi.fn(), refetches: [] as Array<(r: 'stale' | 'decided') => boolean> }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('../duty-gaps-actions', () => ({
  getExtensionRow: (...a: unknown[]) => h.getExt(...a), getUndertimeRow: vi.fn(), getUnmannedRow: vi.fn(),
}))
vi.mock('../ExtensionExpandedPanel', async () => {
  const { useDetailRefetch } = await import('../_shared/detail-refetch')
  function FakePanel({ row }: { row: { id: string; reviewStatus: string } }) {
    const refetch = useDetailRefetch()
    if (refetch) h.refetches.push(refetch)
    return (
      <div>
        <span data-testid="status">{row.reviewStatus}</span>
        <button onClick={() => refetch?.('stale')}>ask-stale</button>
        <button onClick={() => refetch?.('decided')}>ask-decided</button>
      </div>
    )
  }
  return { default: FakePanel }
})
vi.mock('../UndertimeExpandedPanel', () => ({ default: () => null }))
vi.mock('../UnmannedExpandedPanel', () => ({ default: () => null }))

import UrgentDetailSheet from '../UrgentDetailSheet'
import type { UrgentRow } from '../_shared/dashboard-data'

const ROW_A = { id: 'a', stream: 'extensions', daysPending: 2, label: 'Site One · Guard A' } as UrgentRow
const ROW_B = { id: 'b', stream: 'extensions', daysPending: 4, label: 'Site Two · Guard B' } as UrgentRow
const loaded = (id: string, reviewStatus: string) => ({ row: { id, reviewStatus } })
const STALE_NOTICE = 'Someone else already reviewed this item. Its current status is shown below.'
const STALE_LOAD_FAILED = "Someone else already reviewed this item, but its current status couldn't be loaded."

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function sheet(row: UrgentRow | null, open = true) {
  return <UrgentDetailSheet row={row} open={open} onOpenChange={vi.fn()} isAdmin canEdit />
}

beforeEach(() => { h.getExt.mockReset(); h.breadcrumb.mockReset(); h.refetches.length = 0; stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('UrgentDetailSheet re-read', () => {
  it('stale: re-reads the row WITHOUT the skeleton, shows the true status and the notice', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending'))
    render(sheet(ROW_A))
    expect((await screen.findByTestId('status')).textContent).toBe('pending')
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()

    const reread = deferred<ReturnType<typeof loaded>>()
    h.getExt.mockReturnValueOnce(reread.promise)
    fireEvent.click(screen.getByText('ask-stale'))
    // Loading: the current data stays on screen, no skeleton; the notice is already up.
    expect(await screen.findByText(STALE_NOTICE)).toBeTruthy()
    expect(screen.getByTestId('status').textContent).toBe('pending')
    expect(document.querySelector('[aria-busy="true"]')).toBeNull()

    await act(async () => reread.resolve(loaded('a', 'approved')))
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('approved'))
    expect(h.getExt).toHaveBeenCalledTimes(2)
    expect(h.getExt).toHaveBeenLastCalledWith('a')
    expect(screen.getByText(STALE_NOTICE)).toBeTruthy()
  })

  it('decided: re-reads without a notice', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockResolvedValueOnce(loaded('a', 'denied'))
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-decided'))
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('denied'))
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()
  })

  it('a returned error from a decided re-read keeps the current data', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockResolvedValueOnce({ error: 'Row not found' })
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-decided'))
    await waitFor(() => expect(h.getExt).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('status').textContent).toBe('pending')
    expect(screen.queryByText('Row not found')).toBeNull()
  })

  it('a rejected decided re-read keeps the current data and never shows the exception text', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-decided'))
    await waitFor(() => expect(h.getExt).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('status').textContent).toBe('pending')
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
  })

  it('a re-read result that lands after the sheet closed is ignored (and the next open starts fresh)', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending'))
    const { rerender } = render(sheet(ROW_A))
    await screen.findByTestId('status')
    const late = deferred<ReturnType<typeof loaded>>()
    h.getExt.mockReturnValueOnce(late.promise)
    fireEvent.click(screen.getByText('ask-stale'))
    rerender(sheet(ROW_A, false))
    await act(async () => late.resolve(loaded('a', 'approved')))
    expect(screen.queryByTestId('status')).toBeNull()
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()
  })

  it('a re-read result for the previous row is ignored after the sheet switched row, and the notice is cleared', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending'))
    const { rerender } = render(sheet(ROW_A))
    await screen.findByTestId('status')
    const late = deferred<ReturnType<typeof loaded>>()
    h.getExt.mockReturnValueOnce(late.promise)
    fireEvent.click(screen.getByText('ask-stale'))
    h.getExt.mockResolvedValueOnce(loaded('b', 'pending'))
    rerender(sheet(ROW_B))
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('pending'))
    await act(async () => late.resolve(loaded('a', 'approved')))
    expect(screen.getByTestId('status').textContent).toBe('pending')
    expect(screen.queryByText(STALE_NOTICE)).toBeNull() // row b starts without row a's notice
  })

  it('a stale re-read that returns an error shows the fixed could-not-load text, no panel (no review controls) and no false notice', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockResolvedValueOnce({ error: 'Row not found' })
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-stale'))
    expect(await screen.findByText(STALE_LOAD_FAILED)).toBeTruthy()
    expect(screen.queryByTestId('status')).toBeNull()
    expect(screen.queryByText('ask-stale')).toBeNull()
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()
    expect(screen.queryByText('Row not found')).toBeNull()
  })

  it('the could-not-load state offers Retry, which re-reads with stale and shows the panel on success', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockResolvedValueOnce({ error: 'Row not found' })
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-stale'))
    expect(await screen.findByText(STALE_LOAD_FAILED)).toBeTruthy()
    expect(screen.queryByText(/reopen/i)).toBeNull()
    h.getExt.mockResolvedValueOnce(loaded('a', 'approved'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('approved'))
    expect(screen.queryByText(STALE_LOAD_FAILED)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getByText(STALE_NOTICE)).toBeTruthy()
  })

  it('a failed Retry stays in the could-not-load state with Retry still offered', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockResolvedValueOnce({ error: 'Row not found' })
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-stale'))
    await screen.findByText(STALE_LOAD_FAILED)
    h.getExt.mockResolvedValueOnce({ error: 'Row not found' })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(h.getExt).toHaveBeenCalledTimes(3))
    expect(await screen.findByText(STALE_LOAD_FAILED)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('the Retry button sits inside the alert description (under the message, not in the icon column)', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockResolvedValueOnce({ error: 'Row not found' })
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-stale'))
    await screen.findByText(STALE_LOAD_FAILED)
    const description = document.querySelector('[data-slot="alert-description"]')!
    expect(description.contains(screen.getByRole('button', { name: 'Retry' }))).toBe(true)
  })

  it('while a Retry is in flight: no stale notice yet, Retry disabled and busy; success then raises the notice and the panel', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockResolvedValueOnce({ error: 'Row not found' })
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-stale'))
    await screen.findByText(STALE_LOAD_FAILED)
    const reread = deferred<ReturnType<typeof loaded>>()
    h.getExt.mockReturnValueOnce(reread.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    const busy = await screen.findByRole('button', { name: 'Retrying…' })
    expect((busy as HTMLButtonElement).disabled).toBe(true)
    expect(busy.getAttribute('aria-busy')).toBe('true')
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()
    await act(async () => reread.resolve(loaded('a', 'approved')))
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('approved'))
    expect(screen.getByText(STALE_NOTICE)).toBeTruthy()
    expect(screen.queryByText(STALE_LOAD_FAILED)).toBeNull()
  })

  it('a Retry that fails goes back to the could-not-load state with Retry enabled again and no notice', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockResolvedValueOnce({ error: 'Row not found' })
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-stale'))
    await screen.findByText(STALE_LOAD_FAILED)
    const reread = deferred<{ error: string }>()
    h.getExt.mockReturnValueOnce(reread.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('button', { name: 'Retrying…' })
    await act(async () => reread.resolve({ error: 'Row not found' }))
    const again = await screen.findByRole('button', { name: 'Retry' })
    expect((again as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByText(STALE_LOAD_FAILED)).toBeTruthy()
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()
  })

  it('a stale re-read that rejects shows the fixed could-not-load text and never the exception text', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending')).mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(sheet(ROW_A))
    await screen.findByTestId('status')
    fireEvent.click(screen.getByText('ask-stale'))
    expect(await screen.findByText(STALE_LOAD_FAILED)).toBeTruthy()
    expect(screen.queryByTestId('status')).toBeNull()
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'manpower-deviation:detail-refetch')
  })

  it('a late callback from a previous row does nothing: no notice on the new row, its in-flight re-read is not dropped', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending'))
    const { rerender } = render(sheet(ROW_A))
    await screen.findByTestId('status')
    const oldRefetch = h.refetches[h.refetches.length - 1]
    h.getExt.mockResolvedValueOnce(loaded('b', 'pending'))
    rerender(sheet(ROW_B))
    await waitFor(() => expect(h.getExt).toHaveBeenCalledTimes(2))
    await screen.findByTestId('status')
    // Row b asks for its own re-read, which is still in flight when row a's late answer fires the old callback.
    const reread = deferred<ReturnType<typeof loaded>>()
    h.getExt.mockReturnValueOnce(reread.promise)
    fireEvent.click(screen.getByText('ask-decided'))
    await waitFor(() => expect(h.getExt).toHaveBeenCalledTimes(3))
    await act(async () => oldRefetch('stale'))
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()
    expect(h.getExt).toHaveBeenCalledTimes(3)
    await act(async () => reread.resolve(loaded('b', 'denied')))
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('denied'))
  })

  it('a callback fired after the sheet closed does nothing', async () => {
    h.getExt.mockResolvedValueOnce(loaded('a', 'pending'))
    const { rerender } = render(sheet(ROW_A))
    await screen.findByTestId('status')
    const oldRefetch = h.refetches[h.refetches.length - 1]
    rerender(sheet(ROW_A, false))
    let took: boolean | undefined
    await act(async () => { took = oldRefetch('stale') })
    expect(took).toBe(false)
    expect(screen.queryByText(STALE_NOTICE)).toBeNull()
    expect(h.getExt).toHaveBeenCalledTimes(1)
  })
})

describe('UrgentDetailSheet initial load', () => {
  it('a rejected load ends in the fixed error text (no skeleton forever, no exception text) and leaves a breadcrumb', async () => {
    h.getExt.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(sheet(ROW_A))
    expect(await screen.findByText("Couldn't load this item. Close and try again.")).toBeTruthy()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(document.querySelector('[aria-busy="true"]')).toBeNull()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'manpower-deviation:detail-load')
  })

  it('a NEXT_REDIRECT rejection shows no error text and no breadcrumb', async () => {
    h.getExt.mockRejectedValueOnce(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    render(sheet(ROW_A))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText(/Couldn't load this item/)).toBeNull()
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })

  it('a returned error still shows its text', async () => {
    h.getExt.mockResolvedValueOnce({ error: 'Not authorised' })
    render(sheet(ROW_A))
    expect(await screen.findByText('Not authorised')).toBeTruthy()
  })
})
