import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const link = vi.fn()
const linkMany = vi.fn()
const unlink = vi.fn()
const searchSites = vi.fn()
vi.mock('../sub-detachment-actions', () => ({
  linkSubDetachment: (...a: unknown[]) => link(...a),
  linkSubDetachments: (...a: unknown[]) => linkMany(...a),
  unlinkSubDetachment: (...a: unknown[]) => unlink(...a),
  searchSubSites: (...a: unknown[]) => searchSites(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import SubDetachmentsPanel from '../SubDetachmentsPanel'

const MAIN = 'main-1'
const subs = [
  { id: 'sub-a', name: 'Eton Annex', status: 'operational', city: 'Pasig' },
  { id: 'sub-b', name: 'Eton Kiosk', status: 'terminated', city: null },
]
const candidates = [
  { id: 'c-1', name: 'Cyber Park ADHOC', city: 'Quezon City', status: 'operational' },
  { id: 'c-2', name: 'Gateway ADHOC', city: 'Quezon City', status: 'single_post' },
]
const props = (over: Partial<Parameters<typeof SubDetachmentsPanel>[0]> = {}) => ({
  mainId: MAIN, mode: 'pool' as const, subs, candidates, candidatesFailed: false, canEdit: true, ...over,
})
const panel = (over: Partial<Parameters<typeof SubDetachmentsPanel>[0]> = {}) =>
  render(<SubDetachmentsPanel {...props(over)} />)
const UNLINK_COPY = (n: string) => `Unlink ${n}? Its staffing will be counted on its own again from now on. Past days are unchanged.`

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  linkMany.mockResolvedValue({ ok: true, results: [] })
  unlink.mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('SubDetachmentsPanel', () => {
  it('lists each sub as a link to its page with its status', () => {
    panel()
    expect(screen.getByRole('heading', { name: 'Sub-detachments' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Eton Annex' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/sub-a')
    expect(screen.getByRole('link', { name: 'Eton Kiosk' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/sub-b')
    expect(screen.getByText('Operational')).toBeInTheDocument()
    expect(screen.getByText('Terminated')).toBeInTheDocument()
  })

  it('shows an empty state when there are no subs', () => {
    panel({ subs: [] })
    expect(screen.getByText(/No sub-detachments yet/)).toBeInTheDocument()
  })

  it('Remove opens the confirm dialog with the owner wording and does nothing until confirmed', async () => {
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Eton Annex' }))
    const dlg = await dialog()
    expect(within(dlg).getByText(UNLINK_COPY('Eton Annex'))).toBeInTheDocument()
    expect(unlink).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toMatch(/\bHead\b/)
  })

  it('confirming unlinks that sub, closes the dialog and refreshes the page', async () => {
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Eton Annex' }))
    fireEvent.click(await dialogBtn('Unlink'))
    await waitFor(() => expect(unlink).toHaveBeenCalledWith('sub-a'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a refused unlink shows the server copy in an error banner and does not refresh', async () => {
    unlink.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Eton Kiosk' }))
    fireEvent.click(await dialogBtn('Unlink'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Read-only access for your classification')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected call shows fixed copy (never the exception text), leaves a breadcrumb and refreshes once', async () => {
    unlink.mockRejectedValue(new Error('secret internal detail'))
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Eton Annex' }))
    fireEvent.click(await dialogBtn('Unlink'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Unlink failed — check your connection and try again. It may already be unlinked.')
    expect(document.body.textContent).not.toContain('secret internal detail')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sub-detachments:unlink')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected unlink with the server unreachable: no refresh, the connection toast is shown, the fixed copy stays; a refused unlink after it still refreshes once', async () => {
    ping.setReachable(false)
    unlink.mockRejectedValueOnce(new Error('network'))
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Eton Annex' }))
    fireEvent.click(await dialogBtn('Unlink'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Unlink failed — check your connection and try again. It may already be unlinked.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    // the server is back; the retry is refused (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    unlink.mockResolvedValueOnce({ ok: false, error: 'Not allowed.' })
    fireEvent.click(screen.getByRole('button', { name: 'Remove Eton Annex' }))
    fireEvent.click(await dialogBtn('Unlink'))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not allowed.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('while one unlink is in flight only that row is busy (per-row state)', async () => {
    const d = deferred<{ ok: true }>()
    unlink.mockReturnValue(d.promise)
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Eton Annex' }))
    fireEvent.click(await dialogBtn('Unlink'))
    // the open confirm dialog marks the page behind it aria-hidden, hence hidden: true
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove Eton Annex', hidden: true })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Remove Eton Kiosk', hidden: true })).toBeEnabled()
    d.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it('lists the candidates as a checklist; Add selected counts the ticks and is disabled at zero', () => {
    panel()
    const add = screen.getByRole('button', { name: 'Add selected (0)' })
    expect(add).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: /Cyber Park ADHOC/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Gateway ADHOC/ }))
    expect(screen.getByRole('button', { name: 'Add selected (2)' })).toBeEnabled()
  })

  it('adds the ticked ones in ONE call, reports per item, keeps failures ticked, refreshes once', async () => {
    linkMany.mockResolvedValue({
      ok: true,
      results: [{ id: 'c-1', ok: true }, { id: 'c-2', ok: false, error: 'A sub-detachment must have the same company and area as its main detachment.' }],
    })
    panel()
    fireEvent.click(screen.getByRole('checkbox', { name: /Cyber Park ADHOC/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Gateway ADHOC/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (2)' }))
    await waitFor(() => expect(linkMany).toHaveBeenCalledWith(MAIN, ['c-1', 'c-2']))
    await waitFor(() => expect(screen.getByText('Added 1 of 2 — 1 couldn’t be added (see below).')).toBeInTheDocument())
    expect(screen.getByText('A sub-detachment must have the same company and area as its main detachment.')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /Gateway ADHOC/ })).toBeChecked()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a failed row survives the refresh that removes it from the candidates (R4)', async () => {
    const taken = 'This detachment is already a sub-detachment of another main detachment — unlink it first.'
    linkMany.mockResolvedValue({ ok: true, results: [{ id: 'c-1', ok: false, error: taken }, { id: 'c-2', ok: true }] })
    const { rerender } = panel()
    fireEvent.click(screen.getByRole('checkbox', { name: /Cyber Park ADHOC/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Gateway ADHOC/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (2)' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // The refresh: B was added and A was taken elsewhere, so neither is a candidate any more.
    rerender(<SubDetachmentsPanel {...props({ candidates: [{ id: 'c-3', name: 'Other Site', city: null, status: 'operational' }] })} />)
    const list = screen.getByRole('list', { name: 'Couldn\'t add' })
    expect(within(list).getByText('Cyber Park ADHOC')).toBeInTheDocument()
    expect(list).toHaveTextContent(taken)
    expect(screen.queryByRole('checkbox', { name: /Cyber Park ADHOC/ })).toBeNull()
  })

  it('the next Add clears the previous failures', async () => {
    linkMany.mockResolvedValueOnce({ ok: true, results: [{ id: 'c-1', ok: false, error: 'nope' }] })
    panel()
    fireEvent.click(screen.getByRole('checkbox', { name: /Cyber Park ADHOC/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (1)' }))
    await screen.findByRole('list', { name: 'Couldn\'t add' })
    linkMany.mockResolvedValueOnce({ ok: true, results: [{ id: 'c-1', ok: true }] })
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (1)' }))
    await waitFor(() => expect(screen.getByText('Added 1.')).toBeInTheDocument())
    expect(screen.queryByRole('list', { name: 'Couldn\'t add' })).toBeNull()
  })

  it('a refused batch (nothing written) shows the server copy and does not refresh', async () => {
    linkMany.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    panel()
    fireEvent.click(screen.getByRole('checkbox', { name: /Cyber Park ADHOC/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (1)' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Read-only access for your classification')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected batch call shows fixed copy, never the exception text, and refreshes once', async () => {
    linkMany.mockRejectedValue(new Error('socket hang up'))
    panel()
    fireEvent.click(screen.getByRole('checkbox', { name: /Cyber Park ADHOC/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (1)' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Add failed — check your connection and try again. It may already be added.'))
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sub-detachments:link')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected batch call with the server unreachable: no refresh, the connection toast is shown; a refused batch after it still refreshes once', async () => {
    ping.setReachable(false)
    linkMany.mockRejectedValueOnce(new Error('network'))
    panel()
    fireEvent.click(screen.getByRole('checkbox', { name: /Cyber Park ADHOC/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (1)' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Add failed — check your connection and try again. It may already be added.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add selected (1)' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    linkMany.mockResolvedValueOnce({ ok: false, error: 'Too many at once.' })
    fireEvent.click(screen.getByRole('button', { name: 'Add selected (1)' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Too many at once.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('more than 10 candidates: a filter box narrows the list', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `c-${i}`, name: `Site ${i}`, city: null, status: 'operational' }))
    panel({ candidates: [...many, { id: 'c-x', name: 'Omega 36th', city: null, status: 'operational' }] })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter detachments' }), { target: { value: 'omega' } })
    expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  })

  it('a failed candidate read says so', () => {
    panel({ candidatesFailed: true, candidates: [] })
    expect(screen.getByText('Couldn\'t load the detachments you can add — reload and try again.')).toBeInTheDocument()
  })

  it('sub mode: a read-only list of the other subs in the pool, no Add, no Remove', () => {
    panel({ mode: 'sub', mainName: 'Omega Ortigas', candidates: [] })
    expect(screen.getByRole('heading', { name: 'Also pooled with Omega Ortigas' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Eton Annex' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('a failed read of the subs says so instead of "No sub-detachments yet."', () => {
    panel({ subs: [], subsFailed: true })
    expect(screen.getByText('Couldn\'t load the sub-detachments — reload and try again.')).toBeInTheDocument()
    expect(screen.queryByText(/No sub-detachments yet/)).toBeNull()
  })

  it('sub mode: a failed read of the pool-mates says so instead of "No other sub-detachments."', () => {
    panel({ mode: 'sub', mainName: 'Omega Ortigas', subs: [], subsFailed: true, candidates: [] })
    expect(screen.getByText('Couldn\'t load the other sub-detachments — reload and try again.')).toBeInTheDocument()
    expect(screen.queryByText(/No other sub-detachments/)).toBeNull()
  })

  it('rows show the city; Remove is a quiet text button', () => {
    panel()
    expect(screen.getByText('Pasig')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove Eton Annex' })).not.toHaveClass('text-rose-700')
  })

  it('every button is type="button" (the panel renders outside the detachment form)', () => {
    panel()
    for (const b of screen.getAllByRole('button')) expect(b).toHaveAttribute('type', 'button')
  })

  it('read-only (canEdit=false) hides Add and Remove but still lists the subs', () => {
    panel({ canEdit: false })
    expect(screen.getByRole('link', { name: 'Eton Annex' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Add selected/ })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('each sub row shows its own on-duty count (no verdict colouring); a failed count shows a dash', () => {
    panel({
      subs: [
        { id: 'sub-a', name: 'Eton Annex', status: 'operational', city: 'Pasig', onDuty: 7, incoming: 2 },
        { id: 'sub-b', name: 'Eton Kiosk', status: 'operational', city: null, onDuty: null, incoming: null },
      ],
    })
    expect(screen.getByText('On duty 7 · 2 incoming')).toBeInTheDocument()
    expect(screen.getByText('On duty —')).toBeInTheDocument()
  })

  it('explains the per-site count once, as visible text (not per row, not title-only); no note without counts', () => {
    const NOTE = /On-duty counts are for each site only/
    panel({
      subs: [
        { id: 'sub-a', name: 'Eton Annex', status: 'operational', city: null, onDuty: 7, incoming: 0 },
        { id: 'sub-b', name: 'Eton Kiosk', status: 'operational', city: null, onDuty: 1, incoming: 0 },
      ],
    })
    expect(screen.getAllByText(NOTE)).toHaveLength(1)
    cleanup()
    panel()
    expect(screen.queryByText(NOTE)).toBeNull()
    cleanup()
    panel({ mode: 'sub', mainName: 'Omega', candidates: [], subs: [{ id: 'sub-a', name: 'Eton Annex', status: 'operational', city: null, onDuty: 2, incoming: 0 }] })
    expect(screen.getAllByText(NOTE)).toHaveLength(1)
  })

  it('a real zero is shown as 0, not hidden or dashed', () => {
    panel({ subs: [{ id: 'sub-a', name: 'Eton Annex', status: 'operational', city: null, onDuty: 0, incoming: 0 }] })
    expect(screen.getByText('On duty 0')).toBeInTheDocument()
  })

  it('rows without a loaded count show none', () => {
    panel() // fixture rows: onDuty undefined
    expect(screen.queryByText(/On duty/)).toBeNull()
  })

  it('Open pooled roster links to the combined roster, in pool and sub mode; absent without a href', () => {
    const href = '/dashboard/supervisors-portal/roster?dets=main-1,sub-a'
    const { unmount } = panel({ rosterHref: href })
    expect(screen.getByRole('link', { name: 'Open pooled roster' })).toHaveAttribute('href', href)
    unmount()
    const second = panel({ mode: 'sub', mainName: 'Omega Ortigas', candidates: [], rosterHref: href })
    expect(screen.getByRole('link', { name: 'Open pooled roster' })).toHaveAttribute('href', href)
    second.unmount()
    panel({ rosterHref: null })
    expect(screen.queryByRole('link', { name: 'Open pooled roster' })).toBeNull()
  })
})

describe('Suggested tag', () => {
  it('a candidate the grouping matcher suggests carries a Suggested tag; others do not', () => {
    panel({ candidates: [
      { id: 'c-1', name: 'Cyber Park ADHOC', city: null, status: 'operational', suggested: true },
      { id: 'c-2', name: 'Gateway ADHOC', city: null, status: 'operational' },
    ] })
    expect(screen.getAllByText('Suggested')).toHaveLength(1)
    expect(screen.getByRole('checkbox', { name: /Cyber Park ADHOC.*Suggested/ })).toBeInTheDocument()
  })

  it('explains the tag in visible text (a phone has no hover), only when a suggestion is listed', () => {
    const { unmount } = panel({ candidates: [
      { id: 'c-1', name: 'Cyber Park ADHOC', city: null, status: 'operational', suggested: true },
    ] })
    expect(screen.getByTestId('suggested-hint').textContent).toMatch(/Suggested means its name matches this detachment plus a scope word such as ADHOC/)
    unmount()
    panel({ candidates })
    expect(screen.queryByTestId('suggested-hint')).toBeNull()
  })
})

describe('Add selected batch cap', () => {
  const many = Array.from({ length: 51 }, (_, i) => ({ id: `m-${i}`, name: `Site ${String(i).padStart(2, '0')}`, city: null, status: 'operational' }))
  const tickFirst = (n: number) => screen.getAllByRole('checkbox').slice(0, n).forEach((b) => fireEvent.click(b))

  it('50 ticked is allowed; the 51st disables Add with a visible reason, and unticking re-enables it', () => {
    panel({ candidates: many })
    tickFirst(50)
    expect(screen.getByRole('button', { name: 'Add selected (50)' })).toBeEnabled()
    expect(screen.queryByTestId('add-cap-reason')).toBeNull()
    fireEvent.click(screen.getAllByRole('checkbox')[50])
    const btn = screen.getByRole('button', { name: 'Add selected (51)' })
    expect(btn).toBeDisabled()
    expect(screen.getByTestId('add-cap-reason').textContent).toBe('Add at most 50 at a time - untick 1 to continue.')
    expect(btn).toHaveAttribute('aria-describedby', 'add-cap-reason')
    fireEvent.click(btn)
    expect(linkMany).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByRole('checkbox')[50])
    expect(screen.getByRole('button', { name: 'Add selected (50)' })).toBeEnabled()
  })
})

describe('SubDetachmentsPanel: an ok unlink repaints through the reachability probe', () => {
  it('unlink ok with the server unreachable: no refresh, the connection toast is shown, the dialog closes and the row unlocks', async () => {
    ping.setReachable(false)
    unlink.mockResolvedValueOnce({ ok: true })
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Eton Annex' }))
    fireEvent.click(await dialogBtn('Unlink'))
    await waitFor(() => expect(unlink).toHaveBeenCalledWith('sub-a'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('Can’t find a site? search', () => {
  const search = (text: string) => fireEvent.change(screen.getByLabelText('Can’t find a site?'), { target: { value: text } })

  it('shows each match with its reason and a link to the blocking page; a no-match says so', async () => {
    searchSites.mockResolvedValueOnce({ ok: true, rows: [{
      id: 'iub', name: 'HTI IUB', city: null, kind: 'blocked', href: '/dashboard/admin/clients/detachments/iub', linkLabel: 'Open HTI IUB',
      text: 'HTI IUB is under client HTI IUB, not HTI Panel — change its client first.',
    }] })
    panel()
    search('hti')
    const list = await screen.findByRole('list', { name: 'Matching sites' })
    expect(within(list).getByText(/is under client HTI IUB, not HTI Panel/)).toBeInTheDocument()
    expect(within(list).getByRole('link', { name: 'Open HTI IUB' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/iub')
    expect(searchSites).toHaveBeenCalledWith(MAIN, 'hti')

    searchSites.mockResolvedValueOnce({ ok: true, rows: [] })
    search('zzz')
    expect(await screen.findByText('No site matches.')).toBeInTheDocument()
  })

  it('a failed search says so instead of "No site matches."', async () => {
    searchSites.mockResolvedValueOnce({ ok: false, error: 'Search failed. Try again.' })
    panel()
    search('hti')
    expect(await screen.findByRole('alert')).toHaveTextContent('Search failed. Try again.')
    expect(screen.queryByText('No site matches.')).toBeNull()
  })

  it('re-runs the search when a link/unlink refresh changes the offered list, so a verdict is never stale', async () => {
    const eligible = { kind: 'listed', id: 'c-9', name: 'Pasig Annex', city: null, text: "It's in the list above.", href: null, linkLabel: null }
    searchSites.mockResolvedValueOnce({ ok: true, rows: [eligible] })
    const view = panel({ candidates: [...candidates, { id: 'c-9', name: 'Pasig Annex', city: null, status: 'operational' }] })
    search('pasig')
    expect(await screen.findByText("It's in the list above.")).toBeInTheDocument()
    // The Add refresh drops c-9 from the candidates; the re-read now says it is already linked here.
    searchSites.mockResolvedValueOnce({ ok: true, rows: [{ ...eligible, kind: 'blocked', text: 'Pasig Annex is already a sub-detachment of this detachment (Eton).' }] })
    view.rerender(<SubDetachmentsPanel {...props({ candidates })} />)
    expect(await screen.findByText(/is already a sub-detachment of this detachment/)).toBeInTheDocument()
    expect(searchSites).toHaveBeenCalledTimes(2)
  })

  it("does not say 'in the list above' for a candidate the checklist filter is hiding", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `k-${i}`, name: `Site ${i}`, city: null, status: 'operational' }))
    searchSites.mockResolvedValueOnce({ ok: true, rows: [{ kind: 'listed', id: 'k-3', name: 'Site 3', city: null, text: "It's in the list above.", href: null, linkLabel: null }] })
    panel({ candidates: many })
    fireEvent.change(screen.getByLabelText('Filter detachments'), { target: { value: 'Site 7' } })
    search('Site 3')
    expect(await screen.findByText(/the filter there is hiding it/)).toBeInTheDocument()
    expect(screen.queryByText("It's in the list above.")).toBeNull()
  })

  it('re-runs the search when only the page render key changes (the main was reactivated elsewhere: same query, same candidates)', async () => {
    const closed = { kind: 'blocked', id: 'x', name: 'Pasig Annex', city: null, text: 'Eton is closed or has ended, so no site can be added under it — reactivate it first.', href: null, linkLabel: null }
    searchSites.mockResolvedValueOnce({ ok: true, rows: [closed] })
    const view = panel({ renderKey: 'a' })
    search('pasig')
    expect(await screen.findByText(/reactivate it first/)).toBeInTheDocument()
    searchSites.mockResolvedValueOnce({ ok: true, rows: [{ ...closed, kind: 'listed', text: "It's in the list above." }] })
    view.rerender(<SubDetachmentsPanel {...props({ renderKey: 'b' })} />)
    await waitFor(() => expect(searchSites).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText(/reactivate it first/)).toBeNull())
    expect(await screen.findByText(/this list is out of date/)).toBeInTheDocument()
  })

  it('keeps the checklist filter input while a filter is active, even when 10 or fewer candidates remain (so it can be cleared)', () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ id: `k-${i}`, name: `Site ${i}`, city: null, status: 'operational' }))
    const view = panel({ candidates: many })
    fireEvent.change(screen.getByLabelText('Filter detachments'), { target: { value: 'Site 1' } })
    view.rerender(<SubDetachmentsPanel {...props({ candidates: many.slice(0, 10) })} />)
    expect(screen.getByLabelText('Filter detachments')).toHaveValue('Site 1')
  })

  it('is not offered to a viewer who cannot edit Clients', () => {
    panel({ canEdit: false })
    expect(screen.queryByLabelText('Can’t find a site?')).toBeNull()
  })
})
