import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { deferred, clickWhenEnabled } from '@/__tests__/helpers/confirm-dialog'

// Undo in the import panel is bound to the exact link it made (#2015): the single link passes the store it linked, the bulk
// "Confirm all" Undo is ONE bulkUndoLinks call with every linkedPairs pair (#2047), per-pair refusals are counted and the rows that were not
// undone stay linked.
const link = vi.fn()
const undo = vi.fn()
const bulk = vi.fn()
const bulkUndo = vi.fn()
vi.mock('../../reconcile/actions', () => ({
  linkDetachmentToStore: (...a: unknown[]) => link(...a),
  undoLink: (...a: unknown[]) => undo(...a),
  bulkConfirmHighConfidence: (...a: unknown[]) => bulk(...a),
  bulkUndoLinks: (...a: unknown[]) => bulkUndo(...a),
}))

import DoneReconcilePanel from '../DoneReconcilePanel'
import type { ImportMatches } from '../actions'

const m = (id: string, score: number) => ({
  detachment: { id: `d-${id}`, name: `Det ${id}` },
  store: { id: `s-${id}`, store_code: `C-${id}`, store_name: `Store ${id}` },
  score, saName: null,
})
const MATCHES: ImportMatches = { high: [m('a', 95), m('b', 90), m('c', 85)], medium: [] }
const REFUSED = 'Undo did nothing: someone else changed this link since. Reload the page to see the current link.'

beforeEach(() => {
  link.mockResolvedValue({ ok: true, data: { storeCode: 'x', saName: null } })
  undo.mockResolvedValue({ ok: true })
  bulkUndo.mockImplementation(async (i: { pairs: { detachmentId: string; storeId: string }[] }) => ({ ok: true, data: { results: i.pairs.map((p) => ({ ...p, ok: true })) } }))
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DoneReconcilePanel Undo', () => {
  it('single link: Undo passes the detachment AND the store it linked, then puts the row back', async () => {
    render(<DoneReconcilePanel matches={MATCHES} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Det a → Store a' }))
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    expect(link).toHaveBeenCalledWith({ detachmentId: 'd-a', storeId: 's-a', expectUnclassified: false })
    expect(screen.queryByText('Det a')).toBeNull()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(screen.getByText('Det a')).toBeInTheDocument())
    expect(undo).toHaveBeenCalledWith({ detachmentId: 'd-a', storeId: 's-a' })
  })

  it('single link: a refused Undo shows the refusal and leaves the row linked (not back in the list)', async () => {
    undo.mockResolvedValue({ error: REFUSED })
    render(<DoneReconcilePanel matches={MATCHES} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Det a → Store a' }))
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByText(REFUSED)).toBeInTheDocument()
    expect(screen.queryByText('Det a')).toBeNull()
  })

  it('single link: a double click on Undo sends one undoLink (the button is disabled while it runs)', async () => {
    const slow = deferred<unknown>()
    undo.mockReturnValue(slow.promise)
    render(<DoneReconcilePanel matches={MATCHES} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Det a → Store a' }))
    expect(await screen.findByText(/Linked Det a/)).toBeInTheDocument()
    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    await waitFor(() => expect(undoBtn).toBeEnabled()) // the link's own transition has to settle first
    fireEvent.click(undoBtn)
    fireEvent.click(undoBtn)
    expect(undoBtn).toBeDisabled()
    expect(undo).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true })
    await waitFor(() => expect(screen.getByText('Det a')).toBeInTheDocument())
    expect(undo).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(REFUSED)).toBeNull()
  })

  const bulkLinked = (ids: string[]) => ({
    ok: true,
    data: { linked: ids.length, skipped: [], linkedPairs: ids.map((i) => ({ detachmentId: `d-${i}`, storeId: `s-${i}` })) },
  })

  it('bulk: Undo calls bulkUndoLinks once with every pair, and restores all rows when every undo works', async () => {
    bulk.mockResolvedValue(bulkLinked(['a', 'b']))
    render(<DoneReconcilePanel matches={MATCHES} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm all 3' }))
    expect(await screen.findByText('Linked 2; skipped 0.')).toBeInTheDocument()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(bulkUndo).toHaveBeenCalledTimes(1))
    expect(bulkUndo).toHaveBeenCalledWith({ pairs: [{ detachmentId: 'd-a', storeId: 's-a' }, { detachmentId: 'd-b', storeId: 's-b' }] })
    expect(undo).not.toHaveBeenCalled() // never one single undo per pair any more
    await waitFor(() => expect(screen.getByText('Det a')).toBeInTheDocument())
    expect(screen.getByText('Det b')).toBeInTheDocument()
    expect(screen.queryByText(/could not be undone/)).toBeNull()
  })

  it('bulk: a partial result shows "Undid N of M; K could not be undone. <first error>"; only the undone rows are restored', async () => {
    bulk.mockResolvedValue(bulkLinked(['a', 'b']))
    bulkUndo.mockResolvedValue({ ok: true, data: { results: [
      { detachmentId: 'd-a', storeId: 's-a', ok: false, error: REFUSED },
      { detachmentId: 'd-b', storeId: 's-b', ok: true },
    ] } })
    render(<DoneReconcilePanel matches={MATCHES} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm all 3' }))
    expect(await screen.findByText('Linked 2; skipped 0.')).toBeInTheDocument()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByText(`Undid 1 of 2; 1 could not be undone. ${REFUSED}`)).toBeInTheDocument()
    expect(bulkUndo).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Det b')).toBeInTheDocument() // undone: back in the list
    expect(screen.queryByText('Det a')).toBeNull() // refused: still linked
    expect(screen.getByText('Det c')).toBeInTheDocument() // never linked: untouched
  })

  it('bulk: an action error is shown and no row is restored', async () => {
    bulk.mockResolvedValue(bulkLinked(['a', 'b']))
    bulkUndo.mockResolvedValue({ error: 'You do not have permission to reconcile stores.' })
    render(<DoneReconcilePanel matches={MATCHES} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm all 3' }))
    expect(await screen.findByText('Linked 2; skipped 0.')).toBeInTheDocument()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByText('You do not have permission to reconcile stores.')).toBeInTheDocument()
    expect(screen.queryByText('Det a')).toBeNull()
  })

  it('bulk: a double click on Undo sends one bulkUndoLinks call', async () => {
    bulk.mockResolvedValue(bulkLinked(['a', 'b']))
    const slow = deferred<unknown>()
    bulkUndo.mockReturnValueOnce(slow.promise)
    render(<DoneReconcilePanel matches={MATCHES} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm all 3' }))
    expect(await screen.findByText('Linked 2; skipped 0.')).toBeInTheDocument()
    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    await waitFor(() => expect(undoBtn).toBeEnabled()) // the link's own transition has to settle first
    fireEvent.click(undoBtn)
    fireEvent.click(undoBtn)
    expect(undoBtn).toBeDisabled()
    slow.resolve({ ok: true, data: { results: [{ detachmentId: 'd-a', storeId: 's-a', ok: true }, { detachmentId: 'd-b', storeId: 's-b', ok: true }] } })
    await waitFor(() => expect(screen.getByText('Det a')).toBeInTheDocument())
    expect(screen.getByText('Det b')).toBeInTheDocument()
    expect(bulkUndo).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/could not be undone/)).toBeNull()
  })
})

// #2330: { error, linkKept: true } = the link IS committed but its closing-date recheck could not finish. The panel's rows are local state, so
// without dropping the row the committed pair stays offered as "ready to link" (a second Confirm), and the notice vanished after 5 s.
describe('DoneReconcilePanel link kept but unchecked (#2330)', () => {
  // The notice renders on commit but its 5-s dismiss timer is scheduled by a passive effect that may not have flushed yet (it lags under CI
  // load). An advance made before that flush runs first and the timer is then armed AFTER it, so it never fires. Flush effects, then advance.
  const pastDismissDelay = async () => {
    await act(async () => {})
    await act(async () => { vi.advanceTimersByTime(6000) })
  }
  const KEPT = 'The store was linked, but its closing date could not be checked afterwards, so some held reports may stay held.'

  it('drops the committed row and keeps the notice past 5 s until dismissed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
    try {
      link.mockResolvedValue({ error: KEPT, linkKept: true })
      render(<DoneReconcilePanel matches={MATCHES} canEdit />)
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Det a → Store a' }))
      expect(await screen.findByText(KEPT)).toBeInTheDocument()
      expect(screen.queryByText('Det a')).toBeNull()
      await pastDismissDelay()
      expect(screen.getByText(KEPT)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(screen.queryByText(KEPT)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a plain refusal keeps the row and auto-dismisses after 5 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
    try {
      link.mockResolvedValue({ error: 'That store is already linked.' })
      render(<DoneReconcilePanel matches={MATCHES} canEdit />)
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Det a → Store a' }))
      expect(await screen.findByText('That store is already linked.')).toBeInTheDocument()
      expect(screen.getByText('Det a')).toBeInTheDocument()
      await pastDismissDelay()
      expect(screen.queryByText('That store is already linked.')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
