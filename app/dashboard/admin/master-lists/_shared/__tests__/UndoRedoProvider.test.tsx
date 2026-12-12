// Undo / redo used to shift the stacks before the action ran, had no catch and no in-flight guard, and replayed
// bare coordinates blindly. Each op now carries the guard(s) it moved, replays as a compare-and-swap, is taken off
// its stack immediately (an outcome-unknown rejection never re-offers it) and one click can never run twice.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const { saveSlot, moveSlot } = vi.hoisted(() => ({ saveSlot: vi.fn(), moveSlot: vi.fn() }))
vi.mock('../slot-actions', () => ({
  saveSlot: (...a: unknown[]) => saveSlot(...a),
  moveSlot: (...a: unknown[]) => moveSlot(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import { UndoRedoProvider, useUndoRedo, type SlotOpInput } from '../UndoRedoProvider'

type G = { name: string | null; phone: string | null; employeeId: string | null }
const guardA: G = { name: 'Juan', phone: '0917', employeeId: 'e1' }
const empty: G = { name: null, phone: null, employeeId: null }
const saveOp = (slot: number, prev = guardA, next = empty): SlotOpInput => ({ kind: 'save', detId: 'det-1', slot, prev, next })
const moveOp = (displaced: G | null = null): SlotOpInput => ({ kind: 'move', detId: 'det-1', from: 1, to: 3, guard: guardA, displaced })

let ctx: ReturnType<typeof useUndoRedo>
function Probe() {
  ctx = useUndoRedo()
  return (
    <div>
      <span data-testid="state">{`undo:${ctx.canUndo} redo:${ctx.canRedo}`}</span>
      <button type="button" onClick={ctx.undo}>Undo</button>
      <button type="button" onClick={ctx.redo}>Redo</button>
    </div>
  )
}
const mount = () => render(<UndoRedoProvider><Probe /></UndoRedoProvider>)
const record = (op: SlotOpInput) => act(() => { ctx.recordOp(op) })
const state = () => screen.getByTestId('state').textContent
const deferred = <T,>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  // Echoes the target as persisted (a clean value): the round-trip describe below uses a fake that normalises.
  saveSlot.mockImplementation(async (_d: string, _s: number, name: string | null, phone: string | null, employeeId: string | null) => (
    { status: 'saved', persisted: { name, phone, employeeId } }
  ))
  moveSlot.mockResolvedValue({ status: 'moved', displaced: null })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('UndoRedoProvider argument mapping', () => {
  it('undo of a save restores prev and expects the slot to still hold next', async () => {
    mount()
    record(saveOp(2, guardA, { name: 'Pedro', phone: null, employeeId: null }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    expect(saveSlot).toHaveBeenCalledWith('det-1', 2, 'Juan', '0917', 'e1', { expect: { name: 'Pedro', phone: null, employeeId: null } })
  })

  it('redo of a save re-applies next and expects the slot to hold prev', async () => {
    mount()
    record(saveOp(2, guardA, { name: 'Pedro', phone: null, employeeId: null }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(state()).toBe('undo:true redo:false'))
    expect(saveSlot).toHaveBeenLastCalledWith('det-1', 2, 'Pedro', null, null, { expect: guardA })
  })

  it('undo / redo of a move swap back with the moved guard and the displaced one as the expectation', async () => {
    const displaced: G = { name: 'Pedro', phone: null, employeeId: 'e2' }
    mount()
    record(moveOp(displaced))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    expect(moveSlot).toHaveBeenLastCalledWith('det-1', 3, 1, { src: guardA, dst: displaced })
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(state()).toBe('undo:true redo:false'))
    expect(moveSlot).toHaveBeenLastCalledWith('det-1', 1, 3, { src: guardA, dst: displaced })
  })

  it('a move into an empty slot expects an empty slot behind it (dst: null)', async () => {
    mount()
    record(moveOp(null))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    expect(moveSlot).toHaveBeenCalledWith('det-1', 3, 1, { src: guardA, dst: null })
  })
})

// A fake database for one slot: compares the expectation VERBATIM (like set_guard_slot) and stores the NORMALISED target
// (trimmed, blank -> null, a linked employee's canonical name / phone), then reports what it stored.
describe('UndoRedoProvider undo / redo round-trip with a normalising write', () => {
  const canonical: Record<string, { name: string; phone: string }> = { e1: { name: 'Juan Cruz', phone: '0917' } }
  const fakeDb = (initial: G) => {
    let row = initial
    saveSlot.mockImplementation(async (_d: string, _s: number, name: string | null, phone: string | null, employeeId: string | null, opts: { expect: G }) => {
      if (JSON.stringify([row.employeeId, row.name, row.phone]) !== JSON.stringify([opts.expect.employeeId, opts.expect.name, opts.expect.phone])) return { status: 'stale', persisted: row }
      const c = employeeId ? canonical[employeeId] : null
      row = { name: (c?.name ?? name)?.trim() || null, phone: (c?.phone ?? phone)?.trim() || null, employeeId }
      return { status: 'saved', persisted: row }
    })
  }

  it('undo then redo of a cleared legacy slot (name "", phone " 0933 ") is never stale', async () => {
    const legacy: G = { name: '', phone: ' 0933 ', employeeId: null }
    fakeDb(empty) // the clear already happened: the slot is empty
    mount()
    record(saveOp(2, legacy, empty))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(state()).toBe('undo:true redo:false'))
    expect(toast.error).not.toHaveBeenCalled()
    // The redo expected what the undo stored (normalised), not the verbatim legacy value.
    expect(saveSlot).toHaveBeenLastCalledWith('det-1', 2, null, null, null, { expect: { name: null, phone: '0933', employeeId: null } })
  })

  it('a linked save whose recorded next differs from the canonical record: the first undo works because next was the persisted identity', async () => {
    // GuardSlotCell records the persisted identity (canonical name / phone) as next.
    fakeDb({ name: 'Juan Cruz', phone: '0917', employeeId: 'e1' })
    mount()
    record(saveOp(2, { name: 'Old', phone: null, employeeId: null }, { name: 'Juan Cruz', phone: '0917', employeeId: 'e1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(state()).toBe('undo:true redo:false'))
    expect(toast.error).not.toHaveBeenCalled()
    // And a second full cycle still holds.
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('undoing onto a linked employee records the canonical identity the write stored, so the redo is accepted', async () => {
    // prev is a stale snapshot of the linked guard (old name, padded phone); the write stores the canonical record.
    fakeDb(empty)
    mount()
    record(saveOp(2, { name: ' Johnny ', phone: ' 09 ', employeeId: 'e1' }, empty))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(state()).toBe('undo:true redo:false'))
    expect(toast.error).not.toHaveBeenCalled()
    expect(saveSlot).toHaveBeenLastCalledWith('det-1', 2, null, null, null, { expect: { name: 'Juan Cruz', phone: '0917', employeeId: 'e1' } })
  })
})

describe('UndoRedoProvider failure handling', () => {
  it('a rejected undo drops the op from BOTH stacks, toasts the fixed text, records it and re-reads once; a second click does nothing', async () => {
    saveSlot.mockRejectedValueOnce(new Error('Forbidden: this detachment is not in your scope.'))
    mount()
    record(saveOp(2))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Undo failed — check the slot; it may already be undone.'))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Forbidden'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'undo-redo:undo')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(state()).toBe('undo:false redo:false')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await settleProbes()
    expect(saveSlot).toHaveBeenCalledTimes(1)
  })

  it('a rejected redo is dropped the same way', async () => {
    mount()
    record(saveOp(2))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    saveSlot.mockRejectedValueOnce(new Error('network'))
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Redo failed — check the slot; it may already be redone.'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'undo-redo:redo')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(state()).toBe('undo:false redo:false')
  })

  it('a signed-out undo keeps the op (the write never ran): no re-read, the signed-out note, and the retry replays the SAME op, not an older one', async () => {
    const signedOut = Object.assign(new Error('Signed out.'), { digest: 'EW_SIGNED_OUT' })
    mount()
    record(saveOp(2))
    record(saveOp(4))
    saveSlot.mockRejectedValueOnce(signedOut)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You are signed out. Sign in again in a new tab, then try again.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(state()).toBe('undo:true redo:false')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:true redo:true'))
    expect(saveSlot).toHaveBeenCalledTimes(2)
    expect(saveSlot.mock.calls[1][1]).toBe(4)
  })

  it('a signed-out redo goes back on the redo stack', async () => {
    mount()
    record(saveOp(2))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    saveSlot.mockRejectedValueOnce(Object.assign(new Error('Signed out.'), { digest: 'EW_SIGNED_OUT' }))
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(state()).toBe('undo:false redo:true')
  })

  it('a signed-out undo does not put the op back when a newer edit was recorded meanwhile', async () => {
    const d = deferred<unknown>()
    saveSlot.mockReturnValue(d.promise)
    mount()
    record(saveOp(2))
    await act(async () => { ctx.undo() })
    record(saveOp(4))
    await act(async () => { d.reject(Object.assign(new Error('Signed out.'), { digest: 'EW_SIGNED_OUT' })) })
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await settleProbes()
    expect(state()).toBe('undo:true redo:false')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a pick-limit refusal shows the wait text and puts the op BACK (nothing was written): no drop, no re-read', async () => {
    saveSlot.mockResolvedValueOnce({ status: 'rate_limited', message: 'Too many guard picks — wait.', retryAfter: 60 })
    mount()
    record(saveOp(2))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Too many guard picks — wait.'))
    await waitFor(() => expect(state()).toBe('undo:true redo:false'))
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  // A replay can commit with its response lost while its recovery refresh cannot reach the server (the refresh stays OWED). A later replay being
  // refused still proves the server was reached and clears that debt: the refusal wrote and revalidated nothing, so it must run the refresh itself.
  it('a pick-limit refusal still runs the refresh an earlier unreachable rejection left owed', async () => {
    ping.setReachable(false)
    saveSlot.mockRejectedValueOnce(new Error('network'))
    mount()
    record(saveOp(2))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    saveSlot.mockResolvedValueOnce({ status: 'rate_limited', message: 'Too many guard picks — wait.', retryAfter: 60 })
    record(saveOp(3))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Too many guard picks — wait.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a stale answer drops the op, tells the user nothing was undone and re-reads once', async () => {
    moveSlot.mockResolvedValue({ status: 'stale' })
    mount()
    record(moveOp())
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('That slot changed since — nothing was undone.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(state()).toBe('undo:false redo:false')
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a landed undo refreshes nothing itself (the action revalidated) and shows no error', async () => {
    mount()
    record(saveOp(2))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    await settleProbes()
    expect(toast.error).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('UndoRedoProvider concurrency', () => {
  it('two clicks in the same tick run the op once', async () => {
    const d = deferred<unknown>()
    saveSlot.mockReturnValue(d.promise)
    mount()
    record(saveOp(2))
    await act(async () => { ctx.undo(); ctx.undo() })
    expect(saveSlot).toHaveBeenCalledTimes(1)
    await act(async () => { d.resolve({ status: 'saved', persisted: empty }) })
    await waitFor(() => expect(state()).toBe('undo:false redo:true'))
    expect(saveSlot).toHaveBeenCalledTimes(1)
  })

  it('a new edit recorded while an undo is pending: the undone op is NOT pushed to redo, the new one stays on undo (success)', async () => {
    const d = deferred<unknown>()
    saveSlot.mockReturnValue(d.promise)
    mount()
    record(saveOp(2))
    await act(async () => { ctx.undo() })
    record(saveOp(4))
    await act(async () => { d.resolve({ status: 'saved', persisted: empty }) })
    await waitFor(() => expect(saveSlot).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(state()).toBe('undo:true redo:false')
  })

  it('...and on rejection the failed op is gone and the new one stays on undo', async () => {
    const d = deferred<unknown>()
    saveSlot.mockReturnValue(d.promise)
    mount()
    record(saveOp(2))
    await act(async () => { ctx.undo() })
    record(saveOp(4))
    await act(async () => { d.reject(new Error('network')) })
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await settleProbes()
    expect(state()).toBe('undo:true redo:false')
  })
})
