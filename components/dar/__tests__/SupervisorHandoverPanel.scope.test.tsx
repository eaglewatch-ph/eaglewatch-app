import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { createRef } from 'react'

const saveCalls: Array<{ shift: string; notes: string }> = []
let failShift: 'DS' | 'NS' | null = null
let deferNext = false
let releaseDeferred: ((v: { ok: true }) => void) | null = null
vi.mock('@/lib/dar/save-handover', () => ({
  saveHandoverNote: vi.fn((input: { shift: 'DS' | 'NS'; notes: string }) => {
    saveCalls.push({ shift: input.shift, notes: input.notes })
    if (deferNext) { deferNext = false; return new Promise((r) => { releaseDeferred = r as (v: { ok: true }) => void }) }
    return Promise.resolve(input.shift === failShift ? { error: 'boom' } : { ok: true })
  }),
}))
beforeEach(() => { saveCalls.length = 0; failShift = null; deferNext = false; releaseDeferred = null })
afterEach(() => { vi.useRealTimers() })

import { SupervisorHandoverPanel, type SupervisorHandoverPanelHandle } from '../SupervisorHandoverPanel'
import { SupervisorDarScope, useSupervisorDarScope } from '../supervisor-dar-scope'

const day = () => screen.getByLabelText(/day shift handover notes/i) as HTMLTextAreaElement
const night = () => screen.getByLabelText(/night shift handover notes/i) as HTMLTextAreaElement
function Probe({ onScope }: { onScope: (s: ReturnType<typeof useSupervisorDarScope>) => void }) { onScope(useSupervisorDarScope()); return null }
function setup(initial: Array<{ shift: 'DS' | 'NS'; notes: string }> = [{ shift: 'DS', notes: 'stored day note' }]) {
  const ref = createRef<SupervisorHandoverPanelHandle>()
  render(<SupervisorHandoverPanel ref={ref} detachmentId="d1" workDate="2026-10-01" initial={initial} />)
  return ref
}

describe('SupervisorDarScope + panel', () => {
  // MUTATION: drop the scope registration (useImperativeHandle(scope?.handoverRef, …)) -> handoverRef stays null, red.
  it('the panel registers its handle in the scope, and the scope can lock it read-only', async () => {
    let scope!: ReturnType<typeof useSupervisorDarScope>
    render(<SupervisorDarScope><SupervisorHandoverPanel detachmentId="d1" workDate="2026-10-01" initial={[]} /><Probe onScope={(s) => { scope = s }} /></SupervisorDarScope>)
    expect(scope!.handoverRef.current).not.toBeNull()
    expect(day()).not.toBeDisabled()
    await act(async () => { scope!.setLocked(true) })
    expect(day()).toBeDisabled()
    expect(night()).toBeDisabled()
  })
  // MUTATION: `readOnly ?? scope?.locked` -> `scope?.locked ?? readOnly` (scope wins) -> the first assertion goes red;
  // `readOnly ?? scope?.locked` -> `scope?.locked` (prop ignored) -> the second goes red.
  it('an explicit readOnly prop wins over the scope, in both directions', async () => {
    let scope!: ReturnType<typeof useSupervisorDarScope>
    const { rerender } = render(<SupervisorDarScope><SupervisorHandoverPanel detachmentId="d1" workDate="2026-10-01" initial={[]} readOnly={false} /><Probe onScope={(s) => { scope = s }} /></SupervisorDarScope>)
    await act(async () => { scope!.setLocked(true) })
    expect(day()).not.toBeDisabled()           // scope says locked, the explicit prop says editable
    await act(async () => { scope!.setLocked(false) })
    rerender(<SupervisorDarScope><SupervisorHandoverPanel detachmentId="d1" workDate="2026-10-01" initial={[]} readOnly /><Probe onScope={(s) => { scope = s }} /></SupervisorDarScope>)
    expect(day()).toBeDisabled()               // scope says unlocked, the explicit prop says read-only
  })
  it('works with no scope at all (the existing pages and tests)', () => {
    expect(setup().current).not.toBeNull()
    expect(day()).not.toBeDisabled()
  })
})

describe('readSaved — the grammar path reads what is ALREADY persisted and never calls an action (R1)', () => {
  it('a never-touched panel is settled and reports the stored notes', () => {
    const ref = setup()
    expect(ref.current!.readSaved()).toEqual({ saved: { DS: 'stored day note', NS: '' }, unsettled: { DS: false, NS: false }, loaded: { DS: 'stored day note', NS: '' } })
    expect(saveCalls).toHaveLength(0)
  })
  // MUTATION: make readSaved call flush() -> a save starts, "starts no save" red.
  it('typed but not yet saved => that shift is unsettled and `saved` still holds the stored text; calling readSaved starts no save', () => {
    vi.useFakeTimers()
    const ref = setup()
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    const r = ref.current!.readSaved()
    expect(r.unsettled).toEqual({ DS: true, NS: false })
    expect(r.saved.DS).toBe('stored day note')
    expect(saveCalls).toHaveLength(0)
  })
  it('after the debounce autosave lands => settled, `saved` is the typed text', async () => {
    vi.useFakeTimers()
    const ref = setup()
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { vi.advanceTimersByTime(4_100) })
    const r = ref.current!.readSaved()
    expect(r.unsettled.DS).toBe(false)
    expect(r.saved.DS).toBe('typed day note')
  })
  // MUTATION: never mark `saved` on a successful save (drop `savedRef.current[shift] = notes.trim()`) -> settled never returns, red.
  it('a save still in flight => unsettled', async () => {
    vi.useFakeTimers()
    const ref = setup()
    deferNext = true
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { vi.advanceTimersByTime(4_100) })
    expect(ref.current!.readSaved().unsettled.DS).toBe(true)
    await act(async () => { releaseDeferred!({ ok: true }) })
    expect(ref.current!.readSaved().unsettled.DS).toBe(false)
  })
  // Each term of `unsettled` is observable ONLY when the screen text happens to equal `saved` again — the user typed
  // something, then typed the stored text back. These three pin the timer, the queue and the retained failure separately.
  // MUTATION: drop `timers[shift] !== null ||` from unsettled -> the first goes red; `queues[shift] !== null ||` -> the second; `failed[shift] !== null ||` -> the third.
  it('unsettled: an armed timer counts even when the screen text is back to the saved text', () => {
    vi.useFakeTimers()
    const ref = setup()
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    fireEvent.change(day(), { target: { value: 'stored day note' } })   // re-armed with the stored text
    expect(ref.current!.readSaved().unsettled.DS).toBe(true)
  })
  it('unsettled: an in-flight save counts even when the screen text is back to the saved text', async () => {
    vi.useFakeTimers()
    const ref = setup()
    deferNext = true
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { vi.advanceTimersByTime(4_100) })                   // dispatched, in flight
    fireEvent.change(day(), { target: { value: 'stored day note' } })
    await act(async () => { ref.current!.suspend() })                                          // drop the re-armed timer: only the queue is left
    expect(ref.current!.readSaved().unsettled.DS).toBe(true)
    await act(async () => { releaseDeferred!({ ok: true }) })
  })
  it('unsettled: a retained failed save counts even when the screen text is back to the saved text', async () => {
    vi.useFakeTimers()
    const ref = setup()
    failShift = 'DS'
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { vi.advanceTimersByTime(4_100) })                   // failed and retained
    fireEvent.change(day(), { target: { value: 'stored day note' } })
    await act(async () => { ref.current!.suspend() })
    expect(ref.current!.readSaved().unsettled.DS).toBe(true)
  })
  it('a failed save stays unsettled (retained) until a later save succeeds', async () => {
    vi.useFakeTimers()
    const ref = setup()
    failShift = 'DS'
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { vi.advanceTimersByTime(4_100) })
    expect(ref.current!.readSaved().unsettled.DS).toBe(true)
    expect(ref.current!.readSaved().saved.DS).toBe('stored day note')
    failShift = null
    fireEvent.blur(day())
    await act(async () => { await Promise.resolve() })
    expect(ref.current!.readSaved().unsettled.DS).toBe(false)
  })
  // MUTATION: let applyNotes call onChange('DS', notes) (debounced) -> a save is queued, "saveCalls toHaveLength(0)" red.
  it('applyNotes puts accepted text on screen AND in `saved`, without arming a save; markSubmitted promotes only flagged shifts', async () => {
    vi.useFakeTimers()
    const ref = setup([{ shift: 'DS', notes: 'stored day note' }, { shift: 'NS', notes: 'stored night note' }])
    await act(async () => { ref.current!.applyNotes('DS', 'accepted wording') })
    expect(day().value).toBe('accepted wording')
    expect(ref.current!.readSaved().saved.DS).toBe('accepted wording')
    expect(ref.current!.readSaved().unsettled.DS).toBe(false)
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(saveCalls).toHaveLength(0)
    await act(async () => { ref.current!.markSubmitted({ DS: true }) })
    expect(ref.current!.readSaved().loaded).toEqual({ DS: 'accepted wording', NS: 'stored night note' })
  })
  it('applyNotes cancels an armed older debounce so it can never undo the accepted wording', async () => {
    vi.useFakeTimers()
    const ref = setup()
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { ref.current!.applyNotes('DS', 'accepted wording') })
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(saveCalls).toHaveLength(0)
    expect(day().value).toBe('accepted wording')
  })
  it('markSubmitted with nothing flagged changes nothing', async () => {
    const ref = setup()
    await act(async () => { ref.current!.applyNotes('DS', 'accepted wording') })
    await act(async () => { ref.current!.markSubmitted({}) })
    expect(ref.current!.readSaved().loaded.DS).toBe('stored day note')
  })
  // MUTATION: make read() return the useState values (dsValue/nsValue) instead of the mirrors -> the OLD handle returns '' and goes red.
  it('regression: a handle captured BEFORE the edit never reads stale closure values (type-then-read in one tick)', () => {
    const ref = setup()
    const before = ref.current!                       // the handle as it was before the keystroke
    fireEvent.change(night(), { target: { value: 'typed night' } })
    expect(before.read().values.NS).toBe('typed night')
    expect(before.readSaved().unsettled.NS).toBe(true)
  })
})

describe('suspend / resume — an armed debounce can never get ahead of a submit (recheck 2, item 1)', () => {
  // MUTATION: let suspend() fire the pending save instead of dropping the timer -> red.
  it('suspend cancels the ARMED timer without dispatching, keeps the text, and the shift stays unsettled', async () => {
    vi.useFakeTimers()
    const ref = setup()
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { ref.current!.suspend() })
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(saveCalls).toHaveLength(0)
    expect(day().value).toBe('typed day note')
    expect(ref.current!.readSaved().unsettled.DS).toBe(true)
  })
  // MUTATION: never save in resume() (or never set pendingResume in suspend()) -> red; re-arm a 4 s debounce instead of saving now -> red.
  it('resume saves the still-unsaved text IMMEDIATELY (no fresh 4 s wait)', async () => {
    vi.useFakeTimers()
    const ref = setup()
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { ref.current!.suspend() })
    await act(async () => { ref.current!.resume() })
    await act(async () => { await Promise.resolve() })
    expect(saveCalls).toEqual([{ shift: 'DS', notes: 'typed day note' }])
  })
  // MUTATION: drop the `if (suspendedRef.current) return` guard in onBlur -> a save dispatches while suspended, red.
  it('a blur while suspended dispatches nothing and is saved by resume', async () => {
    vi.useFakeTimers()
    const ref = setup()
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { ref.current!.suspend() })
    fireEvent.blur(day())
    expect(saveCalls).toHaveLength(0)
    await act(async () => { ref.current!.resume() })
    await act(async () => { await Promise.resolve() })
    expect(saveCalls).toHaveLength(1)                              // saved at once, not after a fresh debounce
  })
  it('resume does nothing for text that is already saved (accepted via applyNotes) and for an untouched panel', async () => {
    vi.useFakeTimers()
    const ref = setup()
    await act(async () => { ref.current!.suspend() })
    await act(async () => { ref.current!.applyNotes('DS', 'accepted wording') })
    await act(async () => { ref.current!.resume() })
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(saveCalls).toHaveLength(0)
  })
  it('resume does nothing for text that was typed, suspended and THEN accepted via applyNotes', async () => {
    vi.useFakeTimers()
    const ref = setup()
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { ref.current!.suspend() })
    await act(async () => { ref.current!.applyNotes('DS', 'accepted wording') })
    await act(async () => { ref.current!.resume() })
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(saveCalls).toHaveLength(0)
  })
  // MUTATION: make suspend() also abort/ignore an in-flight save (e.g. clear savedRef / failedRef) -> red.
  it('a save ALREADY dispatched before suspend is untouched (today\'s behaviour)', async () => {
    vi.useFakeTimers()
    const ref = setup()
    deferNext = true
    fireEvent.change(day(), { target: { value: 'typed day note' } })
    await act(async () => { vi.advanceTimersByTime(4_100) })        // dispatched, in flight
    await act(async () => { ref.current!.suspend() })
    await act(async () => { releaseDeferred!({ ok: true }) })
    expect(saveCalls).toHaveLength(1)
    expect(ref.current!.readSaved().saved.DS).toBe('typed day note')
  })
})
