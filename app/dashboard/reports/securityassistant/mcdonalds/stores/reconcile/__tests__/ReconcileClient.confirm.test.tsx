import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

const link = vi.fn()
const unlink = vi.fn()
const unlinkPair = vi.fn()
const classify = vi.fn()
const bulk = vi.fn()
const changeClassification = vi.fn()
vi.mock('../actions', () => ({
  linkDetachmentToStore: (...a: unknown[]) => link(...a),
  undoLink: (...a: unknown[]) => unlink(...a),
  unlinkStorePair: (...a: unknown[]) => unlinkPair(...a),
  classifyDetachment: (...a: unknown[]) => classify(...a),
  bulkConfirmHighConfidence: (...a: unknown[]) => bulk(...a),
  changeClassification: (...a: unknown[]) => changeClassification(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile',
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
vi.mock('../ReconcileMapPanel', () => ({ default: () => null }))

import ReconcileClient from '../ReconcileClient'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import type { ReconRow, ReportBuckets, ClassifiedRow } from '../types'

const store = (id: string) => ({ id, store_code: `C-${id}`, store_name: `Store ${id}`, region: null, pc: null, agency: null })
const row = (id: string, band: 'high' | 'medium' | 'low'): ReconRow => ({
  detachment: { id: `d-${id}`, name: `Det ${id}`, status: 'operational', city: null, area: null, latitude: null, longitude: null, store_code: null },
  candidates: [{ store: store(id), score: band === 'high' ? 90 : 60, band }],
  saName: null,
  coverage: { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null },
})
const ROWS = [row('a', 'high'), row('b', 'high'), row('c', 'medium')]
const PAIRS = [
  { detachmentId: 'd-a', storeId: 'a' },
  { detachmentId: 'd-b', storeId: 'b' },
]

const counts = { activeTotal: 10, activeLinked: 4, activeResolved: 4, activeFranchise: 0 }
const report = { classified: [], storesOursUnlinked: [], storesLinkedElsewhere: [] }
const ASOF = '2026-11-13T04:00:00Z' // 12:00 PM PHT
const ui = (rows: ReconRow[], canEdit = true, c = counts, asOf = ASOF, rep: ReportBuckets = report) => (
  <ReconcileClient initialRows={rows} linkedRows={[]} unlinkedStores={[]} closedStores={[]} report={rep} counts={c} canEdit={canEdit} today="2026-11-13" asOf={asOf} canOpenAdmin={false} />
)
const renderIt = (rows: ReconRow[] = ROWS, canEdit = true) => render(ui(rows, canEdit))
const trigger = () => screen.getByRole('button', { name: /Confirm all High-confidence/ })
const ok = (linkedPairs: typeof PAIRS, skipped: { detachmentId: string; reason: string }[] = []) =>
  ({ ok: true, data: { linked: linkedPairs.length, skipped, linkedPairs } })

beforeEach(() => {
  stubPing()
  bulk.mockResolvedValue(ok(PAIRS))
  link.mockResolvedValue({ ok: true, data: { storeCode: 'x', saName: null } })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('ReconcileClient bulk "Confirm all High-confidence" confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    renderIt()
    fireEvent.click(trigger())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Confirm 2 high-confidence links?')
    expect(within(dlg).getByRole('button', { name: 'Link' })).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(bulk).not.toHaveBeenCalled()
  })

  it('uses the singular for one link', async () => {
    renderIt([row('a', 'high'), row('c', 'medium')])
    fireEvent.click(trigger())
    expect(await dialog()).toHaveTextContent('Confirm 1 high-confidence link?')
  })

  it('Cancel runs nothing and leaves the queue alone', async () => {
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(bulk).not.toHaveBeenCalled()
    expect(screen.getByText('Det a')).toBeInTheDocument()
    expect(screen.queryByText(/^Linked \d/)).toBeNull()
  })

  it('Confirm sends exactly the pairs counted in the title, once, and reports all linked', async () => {
    renderIt()
    fireEvent.click(trigger())
    expect(await dialog()).toHaveTextContent('Confirm 2 high-confidence links?')
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linked 2 stores')).toBeInTheDocument()
    expect(bulk).toHaveBeenCalledTimes(1)
    expect(bulk).toHaveBeenCalledWith({ pairs: PAIRS, expectUnclassified: true })
    // only the linked rows leave the queue
    expect(screen.queryByText('Det a')).toBeNull()
    expect(screen.queryByText('Det b')).toBeNull()
    expect(screen.getByText('Det c')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('reports a partial result with both counts and keeps the skipped row queued', async () => {
    bulk.mockResolvedValueOnce(ok([PAIRS[0]], [{ detachmentId: 'd-b', reason: 'store already linked' }]))
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linked 1 of 2 — 1 skipped')).toBeInTheDocument()
    expect(screen.queryByText('Det a')).toBeNull()
    expect(screen.getByText('Det b')).toBeInTheDocument()
    expect(screen.queryByText(/^Linked 2/)).toBeNull()
  })

  it('reports "Nothing linked" when every pair was skipped', async () => {
    bulk.mockResolvedValueOnce(ok([], [
      { detachmentId: 'd-a', reason: 'no longer high-confidence' },
      { detachmentId: 'd-b', reason: 'no longer high-confidence' },
    ]))
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Nothing linked — 2 skipped')).toBeInTheDocument()
    expect(screen.queryByText(/^Linked \d/)).toBeNull()
    expect(screen.getByText('Det a')).toBeInTheDocument()
    expect(screen.getByText('Det b')).toBeInTheDocument()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    bulk.mockReturnValue(slow.promise)
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    const pending = await dialogBtn('Linking…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(bulk).toHaveBeenCalledTimes(1)
    slow.resolve(ok(PAIRS))
    expect(await screen.findByText('Linked 2 stores')).toBeInTheDocument()
  })

  it('a returned { error } shows it in the page toast, closes, and a retry works', async () => {
    bulk.mockResolvedValueOnce({ error: 'Too many requests' })
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Too many requests')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Det a')).toBeInTheDocument()
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Link'))
    expect(await screen.findByText('Linked 2 stores')).toBeInTheDocument()
    expect(bulk).toHaveBeenCalledTimes(2)
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows and the fixed sentence stays', async () => {
    stubPing({ reachable: false })
    bulk.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linking failed — check your connection and try again. It may already be linked.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Linking failed — check your connection and try again. It may already be linked.')).toBeInTheDocument()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, and a retry works', async () => {
    bulk.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linking failed — check your connection and try again. It may already be linked.')).toBeInTheDocument()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'mcdo-reconcile:bulk-confirm')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Link'))
    expect(await screen.findByText('Linked 2 stores')).toBeInTheDocument()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    bulk.mockRejectedValueOnce('boom')
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linking failed — check your connection and try again. It may already be linked.')).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no error text, queue untouched', async () => {
    bulk.mockRejectedValueOnce(nextRedirect())
    renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText('NEXT_REDIRECT')).toBeNull()
    expect(screen.queryByText(/Something went wrong/)).toBeNull()
    expect(screen.getByText('Det a')).toBeInTheDocument()
  })

  it('is not offered to a viewer who cannot edit', () => {
    renderIt(ROWS, false)
    expect(screen.queryByRole('button', { name: /Confirm all High-confidence/ })).toBeNull()
  })
})

describe('ReconcileClient "active linked" figure', () => {
  const rowOf = (name: string) => screen.getByText(name).closest('div.rounded-lg') as HTMLElement

  it('classifying a detachment does not raise it; linking does, and Undo takes it back', async () => {
    classify.mockResolvedValue({ ok: true })
    unlink.mockResolvedValue({ ok: true, data: {} })
    renderIt()
    expect(screen.getByText('4')).toBeInTheDocument() // 4 / 10
    fireEvent.click(within(rowOf('Det c')).getByRole('button', { name: 'Roving / multi-store' }))
    expect(await screen.findByText(/Marked Det c as Roving/)).toBeInTheDocument()
    expect(classify).toHaveBeenCalledWith({ detachmentId: 'd-c', classification: 'roving' })
    expect(screen.queryByText('Det c')).toBeNull()
    expect(screen.getByText('4')).toBeInTheDocument() // still 4: it is classified, not linked
    expect(screen.queryByText('5')).toBeNull()
    await clickWhenEnabled(() => within(rowOf('Det a')).getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument() // the link moved it
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())
    expect(screen.queryByText('5')).toBeNull()
  })
})

describe('ReconcileClient single-link Undo is bound to the link it made (#2015)', () => {
  const rowOf = (name: string) => screen.getByText(name).closest('div.rounded-lg') as HTMLElement
  const REFUSED = 'Undo did nothing: someone else changed this link since. Reload the page to see the current link.'

  it('passes the detachment AND the store the link made', async () => {
    unlink.mockResolvedValue({ ok: true })
    renderIt()
    await clickWhenEnabled(() => within(rowOf('Det a')).getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(unlink).toHaveBeenCalledTimes(1))
    expect(unlink).toHaveBeenCalledWith({ detachmentId: 'd-a', storeId: 'a' })
  })

  it('a refused Undo shows the server text, keeps the link (count stays 5) and does not put the row back in the queue', async () => {
    unlink.mockResolvedValue({ error: REFUSED })
    renderIt()
    await clickWhenEnabled(() => within(rowOf('Det a')).getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByText(REFUSED)).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument()
    expect(screen.queryByText('Det a')).toBeNull()
  })

  it('a double click on Undo sends one undoLink: the button is disabled while it runs, so no false "someone else changed this" refusal', async () => {
    const slow = deferred<unknown>()
    unlink.mockReturnValue(slow.promise)
    renderIt()
    await clickWhenEnabled(() => within(rowOf('Det a')).getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    await waitFor(() => expect(undoBtn).toBeEnabled()) // the link's own transition has to settle first
    fireEvent.click(undoBtn)
    fireEvent.click(undoBtn)
    expect(undoBtn).toBeDisabled()
    expect(unlink).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true })
    await waitFor(() => expect(screen.getByText('Det a')).toBeInTheDocument())
    expect(unlink).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(REFUSED)).toBeNull()
  })
})

describe('ReconcileClient region keyboard handler vs the dialog', () => {
  it('Enter on the dialog\'s Cancel does not confirm the active row\'s link', async () => {
    renderIt()
    fireEvent.click(trigger())
    const cancel = await dialogBtn('Cancel')
    fireEvent.keyDown(cancel, { key: 'Enter' })
    fireEvent.keyDown(cancel, { key: 'j' })
    expect(link).not.toHaveBeenCalled()
    expect(bulk).not.toHaveBeenCalled()
  })

  it('Enter / j on a focused button (a row\'s classify button, the toolbar) does not confirm or move: the button keeps its own behaviour', async () => {
    renderIt()
    const classifyBtn = within(screen.getByText('Det a').closest('div.rounded-lg') as HTMLElement).getByRole('button', { name: 'Roving / multi-store' })
    classifyBtn.focus()
    fireEvent.keyDown(classifyBtn, { key: 'Enter' })
    fireEvent.keyDown(classifyBtn, { key: 'j' })
    fireEvent.keyDown(trigger(), { key: 'Enter' })
    expect(link).not.toHaveBeenCalled()
    expect(bulk).not.toHaveBeenCalled()
    expect(classify).not.toHaveBeenCalled() // keyDown alone never activates a button
  })

  it('Enter inside a listbox / menu / dialog / contenteditable / link / textarea is ignored by the queue shortcuts', () => {
    renderIt()
    const region = screen.getByRole('region', { name: 'Reconciliation queue' })
    const host = (html: string) => {
      const el = document.createElement('div')
      el.innerHTML = html
      region.appendChild(el)
      return el.firstElementChild as HTMLElement
    }
    const targets = [
      host('<ul role="listbox"><li id="opt">x</li></ul>').querySelector('#opt') as HTMLElement,
      host('<div role="menu"><span id="m">x</span></div>').querySelector('#m') as HTMLElement,
      host('<div role="dialog"><span id="dlg">x</span></div>').querySelector('#dlg') as HTMLElement,
      host('<div contenteditable="true"><span id="ce">x</span></div>').querySelector('#ce') as HTMLElement,
      host('<a href="#x">go</a>'),
      host('<textarea></textarea>'),
    ]
    for (const t of targets) fireEvent.keyDown(t, { key: 'Enter' })
    expect(link).not.toHaveBeenCalled()
  })

  it('Enter inside the region still confirms the active row (shortcut intact)', async () => {
    renderIt()
    fireEvent.keyDown(screen.getByRole('region', { name: 'Reconciliation queue' }), { key: 'Enter' })
    await waitFor(() => expect(link).toHaveBeenCalledTimes(1))
    expect(link).toHaveBeenCalledWith({ detachmentId: 'd-a', storeId: 'a', expectUnclassified: true })
  })
})

// The queue is local state seeded from `initialRows`, so after a REJECTED bulk confirm (it may have committed)
// the refreshed props must be adopted. `rerender` with new props stands in for the refresh landing.
describe('ReconcileClient bulk confirm rejected: the displayed queue shows the truth', () => {
  const reject = async () => {
    bulk.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    const view = renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linking failed — check your connection and try again. It may already be linked.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    return view
  }

  it('(1) committed but rejected: the fresh read has no linked rows, so they leave the queue', async () => {
    const view = await reject()
    // nothing is dropped until the authoritative read lands
    expect(screen.getByText('Det a')).toBeInTheDocument()
    view.rerender(ui([row('c', 'medium')], true, { ...counts, activeLinked: 6 }))
    await waitFor(() => expect(screen.queryByText('Det a')).toBeNull())
    expect(screen.queryByText('Det b')).toBeNull()
    expect(screen.getByText('Det c')).toBeInTheDocument()
    expect(screen.getByText('6')).toBeInTheDocument() // 6 / 10 active linked, no double count
    expect(screen.queryByText(/^Linked \d/)).toBeNull()
  })

  it('(2) NOT committed: the fresh read still has every row, so the queue keeps them (never shows them linked)', async () => {
    const view = await reject()
    view.rerender(ui([row('a', 'high'), row('b', 'high'), row('c', 'medium')]))
    await waitFor(() => expect(screen.getByText('Det a')).toBeInTheDocument())
    expect(screen.getByText('Det b')).toBeInTheDocument()
    expect(screen.getByText('Det c')).toBeInTheDocument()
    expect(screen.getByText('4')).toBeInTheDocument() // 4 / 10 active linked, unchanged
    expect(screen.queryByText(/^Linked \d/)).toBeNull()
  })

  it('(3) the re-read never lands: the last confirmed queue stays, with the may-already-be-linked sentence', async () => {
    await reject()
    expect(screen.getByText('Det a')).toBeInTheDocument()
    expect(screen.getByText('Det b')).toBeInTheDocument()
    expect(screen.getByText('Det c')).toBeInTheDocument()
    expect(screen.getByText('Linking failed — check your connection and try again. It may already be linked.')).toBeInTheDocument()
    expect(screen.queryByText(/^Linked \d/)).toBeNull()
  })

  it('keeps an earlier single link (and its Undo) intact: the adopted rows are the server truth and the count restarts from the fresh counts', async () => {
    unlink.mockResolvedValue({ ok: true, data: {} })
    link.mockResolvedValue({ ok: true, data: { storeCode: 'x', saName: null } })
    bulk.mockRejectedValueOnce(new Error('boom'))
    const view = renderIt()
    // link row a on its own: it leaves the queue locally and the count goes 4 → 5
    fireEvent.click(within(screen.getByText('Det a').closest('div.rounded-lg') as HTMLElement).getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('Det a')).toBeNull())
    expect(screen.getByText('5')).toBeInTheDocument()
    // a bulk confirm of the remaining high-confidence row then rejects
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Link'))
    expect(await screen.findByText('Linking failed — check your connection and try again. It may already be linked.')).toBeInTheDocument()
    // the refresh lands with the server's truth: a linked (committed earlier), b and c still queued, count 5
    view.rerender(ui([row('b', 'high'), row('c', 'medium')], true, { ...counts, activeLinked: 5 }))
    await waitFor(() => expect(screen.getByText('Det b')).toBeInTheDocument())
    expect(screen.queryByText('Det a')).toBeNull()
    expect(screen.getByText('5')).toBeInTheDocument() // not 6: the stale local +1 was dropped with the resync
  })

  it('a successful call never adopts props: a later prop change leaves local rows alone', async () => {
    const view = renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linked 2 stores')).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
    // a stale-looking prop arriving later must not resurrect the linked rows
    view.rerender(ui([...ROWS]))
    expect(screen.queryByText('Det a')).toBeNull()
    expect(screen.getByText('Det c')).toBeInTheDocument()
  })
})

// counts and asOf are a snapshot taken with the lists: a successful action revalidates the page and delivers newer
// props, which must NOT be adopted piecemeal (only the resync effect adopts them, together with the lists).
describe('ReconcileClient: asOf and counts stay with the snapshot they describe', () => {
  const NEWER = '2026-11-13T06:00:00Z' // 2:00 PM PHT
  const confirmRow = (id: string) =>
    fireEvent.click(within(screen.getByText(`Det ${id}`).closest('div.rounded-lg') as HTMLElement).getByRole('button', { name: 'Confirm' }))

  it('after a successful link, a newer asOf arriving with fresh props does not relabel the retained guard figures', async () => {
    const view = renderIt([row('a', 'high'), row('c', 'medium')])
    confirmRow('a')
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    // the revalidation lands: newer time (and, in reality, fresh coverage the client keeps ignoring on a normal success)
    view.rerender(ui([row('c', 'medium')], true, { ...counts, activeLinked: 5 }, NEWER))
    const lines = screen.getAllByTestId('guards-line')
    expect(lines.length).toBeGreaterThan(0)
    for (const l of lines) {
      expect(l).toHaveTextContent('(as of 12:00 PM)')
      expect(l).not.toHaveTextContent('(as of 02:00 PM)')
    }
  })

  it('a resync adopts the newer asOf together with the fresh lists', async () => {
    bulk.mockRejectedValueOnce(new Error('boom'))
    const view = renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    view.rerender(ui([row('c', 'medium')], true, { ...counts, activeLinked: 6 }, NEWER))
    await waitFor(() => expect(screen.getAllByTestId('guards-line')[0]).toHaveTextContent('(as of 02:00 PM)'))
  })

  it('active linked after a successful single link is +1 even when the revalidated counts (already +1) arrive', async () => {
    const view = renderIt()
    confirmRow('a')
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument()
    view.rerender(ui([row('b', 'high'), row('c', 'medium')], true, { ...counts, activeLinked: 5 }))
    expect(screen.getByText('5')).toBeInTheDocument() // not 6
    expect(screen.queryByText('6')).toBeNull()
  })

  it('active linked after a successful bulk of 2 is +2 even when the revalidated counts (already +2) arrive', async () => {
    const view = renderIt()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linked 2 stores')).toBeInTheDocument()
    expect(screen.getByText('6')).toBeInTheDocument()
    view.rerender(ui([row('c', 'medium')], true, { ...counts, activeLinked: 6 }))
    expect(screen.getByText('6')).toBeInTheDocument() // not 8
    expect(screen.queryByText('8')).toBeNull()
  })
})

describe('ReconcileClient bulk confirm keeps the Eaglewatch-stores-unlinked list in step', () => {
  const lonely = (id: string) => ({ ...store(id), agency: 'Eaglewatch' })
  it('removes the stores the server linked from that list and keeps skipped / other ones', async () => {
    // store a is both an Eaglewatch-flagged unlinked store and row a's top candidate; the server links a, skips b.
    const rep = { classified: [], storesOursUnlinked: [lonely('a'), lonely('b'), lonely('z')], storesLinkedElsewhere: [] }
    bulk.mockResolvedValue(ok([PAIRS[0]], [{ detachmentId: 'd-b', reason: 'changed' }]))
    render(ui(ROWS, true, counts, ASOF, rep))
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Link'))
    expect(await screen.findByText('Linked 1 of 2 — 1 skipped')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Eaglewatch stores unlinked/ }))
    expect(screen.queryByText('Store a')).toBeNull()
    expect(screen.getByText('Store b')).toBeInTheDocument()
    expect(screen.getByText('Store z')).toBeInTheDocument()
  })
})

// #2330: the server answers { error, linkKept: true } when a link IS committed but its closing-date recheck could not finish. The rows are
// client-owned, so without a resync the post stays in "To reconcile" and the store in the unlinked list although the link exists, and the
// notice vanished after 5 s with nothing to read it back.
describe('ReconcileClient link kept but unchecked (#2330)', () => {
  // The notice renders on commit but its 5-s dismiss timer is scheduled by a passive effect that may not have flushed yet (it lags under CI
  // load). An advance made before that flush runs first and the timer is then armed AFTER it, so it never fires. Flush effects, then advance.
  const pastDismissDelay = async () => {
    await act(async () => {})
    await act(async () => { vi.advanceTimersByTime(6000) })
  }
  const KEPT = 'The store was linked, but its closing date could not be checked afterwards, so some held reports may stay held.'
  const confirmA = () => fireEvent.click(within(screen.getByText('Det a').closest('div.rounded-lg') as HTMLElement).getByRole('button', { name: 'Confirm' }))

  it('adopts the fresh props (the committed post leaves the queue) and keeps the notice past 5 s until dismissed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
    try {
      link.mockResolvedValue({ error: KEPT, linkKept: true })
      const view = renderIt()
      confirmA()
      expect(await screen.findByText(KEPT)).toBeInTheDocument()
      // the action revalidated the page: its fresh props have the post gone and the count up
      view.rerender(ui([row('b', 'high'), row('c', 'medium')], true, { ...counts, activeLinked: 5 }))
      await waitFor(() => expect(screen.queryByText('Det a')).toBeNull())
      expect(screen.getByText('Det b')).toBeInTheDocument()
      await pastDismissDelay()
      expect(screen.getByText(KEPT)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(screen.queryByText(KEPT)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a plain refusal still leaves the rows alone and auto-dismisses after 5 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
    try {
      link.mockResolvedValue({ error: 'That store is already linked.' })
      const view = renderIt()
      confirmA()
      expect(await screen.findByText('That store is already linked.')).toBeInTheDocument()
      view.rerender(ui([row('b', 'high'), row('c', 'medium')]))
      expect(screen.getByText('Det a')).toBeInTheDocument() // nothing committed: no resync
      await pastDismissDelay()
      expect(screen.queryByText('That store is already linked.')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ReconcileClient class change on a roving post (#2525)', () => {
  // Failure caught: one click on "Mark as ..." / "Return to queue" of a roving card deletes the post's whole hand-built store list (the recon trigger drops it) with no undo.
  const classified = (id: string, classification: ClassifiedRow['classification'], rovingStores?: ClassifiedRow['rovingStores']): ClassifiedRow => ({
    detachment: row(id, 'low').detachment, classification, note: null, coverage: { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null },
    ...(rovingStores ? { rovingStores } : {}),
  })
  const openClassified = (rows: ClassifiedRow[]) => {
    render(ui([], true, counts, ASOF, { ...report, classified: rows }))
    fireEvent.click(screen.getByRole('tab', { name: /Intentionally unlinked/ }))
  }
  const cardOf = (name: string) => screen.getByText(name).closest('[data-testid="classified-row"]') as HTMLElement

  beforeEach(() => { changeClassification.mockResolvedValue({ ok: true }) })

  it('a roving card with stores asks first for "Mark as", names the store count, and changes nothing until confirmed', async () => {
    openClassified([classified('r', 'roving', [store('s1'), store('s2')])])
    fireEvent.click(within(cardOf('Det r')).getByRole('button', { name: 'Mark Det r as Non-store post' }))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('2 stores are removed')
    expect(dlg).toHaveTextContent('cannot be undone')
    expect(changeClassification).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Change class'))
    await waitFor(() => expect(changeClassification).toHaveBeenCalledWith({ detachmentId: 'd-r', expected: 'roving', to: 'non_store', seenStoreIds: ['s1', 's2'] }))
    expect(changeClassification).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Marked Det r as Non-store post')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('"Return to queue" asks too, Cancel changes nothing, and a refusal shows the server text', async () => {
    openClassified([classified('r', 'roving', [store('s1')])])
    fireEvent.click(within(cardOf('Det r')).getByRole('button', { name: 'Return Det r to queue' }))
    expect(await dialog()).toHaveTextContent('1 store is removed')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(changeClassification).not.toHaveBeenCalled()
    changeClassification.mockResolvedValueOnce({ error: 'Another operator changed this post.' })
    fireEvent.click(within(cardOf('Det r')).getByRole('button', { name: 'Return Det r to queue' }))
    fireEvent.click(await dialogBtn('Return to queue'))
    expect(await screen.findByText('Another operator changed this post.')).toBeInTheDocument()
    expect(changeClassification).toHaveBeenCalledWith({ detachmentId: 'd-r', expected: 'roving', to: null, seenStoreIds: ['s1'] })
  })

  it('the card sends the list it showed, and a refusal because the list changed shows the server text and re-reads the page', async () => {
    changeClassification.mockResolvedValueOnce({ error: 'This post’s store list changed. Reload the page and try again.', listChanged: true })
    openClassified([classified('e', 'roving', [])])
    fireEvent.click(within(cardOf('Det e')).getByRole('button', { name: 'Return Det e to queue' }))
    expect(await screen.findByText('This post’s store list changed. Reload the page and try again.')).toBeInTheDocument()
    expect(changeClassification).toHaveBeenCalledWith({ detachmentId: 'd-e', expected: 'roving', to: null, seenStoreIds: [] })
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(screen.getByText('Det e')).toBeInTheDocument()
  })

  it('a roving card with an empty list, and a non-roving card, change straight away', async () => {
    openClassified([classified('e', 'roving', []), classified('n', 'non_store')])
    fireEvent.click(within(cardOf('Det e')).getByRole('button', { name: 'Mark Det e as Non-store post' }))
    await waitFor(() => expect(changeClassification).toHaveBeenCalledWith({ detachmentId: 'd-e', expected: 'roving', to: 'non_store', seenStoreIds: [] }))
    await clickWhenEnabled(() => within(cardOf('Det n')).getByRole('button', { name: 'Mark Det n as Roving / multi-store' }))
    await waitFor(() => expect(changeClassification).toHaveBeenCalledWith({ detachmentId: 'd-n', expected: 'non_store', to: 'roving' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})
