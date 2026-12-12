// components/dar/__tests__/SupervisorHandoverPanel.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { createRef } from 'react'

const saveCalls: unknown[] = []
// Every call gets its OWN resolver (pushed in call order) so a test can
// resolve two outstanding saves in whatever order it wants — `resolveSave`
// is kept as an alias for `resolvers[resolvers.length - 1]` for the existing
// single-save tests below.
const resolvers: Array<(v: { ok: true } | { error: string }) => void> = []
// Codex recheck finding 1: the matching REJECT handle per call, so a test can
// make a save reject (network drop / stale action id) instead of returning
// { error }.
const rejecters: Array<(e: unknown) => void> = []
let resolveSave: (v: { ok: true } | { error: string }) => void = () => {}

vi.mock('@/lib/dar/save-handover', () => ({
  saveHandoverNote: vi.fn((input: unknown) => {
    saveCalls.push(input)
    return new Promise((resolve, reject) => { resolvers.push(resolve); rejecters.push(reject); resolveSave = resolve })
  }),
}))

beforeEach(() => { saveCalls.length = 0; resolvers.length = 0; rejecters.length = 0 })

import { SupervisorHandoverPanel, type SupervisorHandoverPanelHandle } from '../SupervisorHandoverPanel'

describe('SupervisorHandoverPanel.flush', () => {
  it('fires a pending debounce timer immediately and resolves once it lands', async () => {
    vi.useFakeTimers()
    const ref = createRef<SupervisorHandoverPanelHandle>()
    render(<SupervisorHandoverPanel ref={ref} detachmentId="d1" workDate="2026-09-28" initial={[]} />)
    // P2-11 (Codex): query by LABEL (aria-label), not the shared placeholder
    // text both textareas carry — a `getByPlaceholderText` singular query
    // against that shared text throws ("found multiple elements"), and the
    // plural form can't distinguish DS from NS either.
    fireEvent.change(screen.getByLabelText(/day shift handover notes/i), { target: { value: 'New note' } })
    expect(saveCalls).toHaveLength(0) // still debouncing

    let flushed = false
    const flushPromise = ref.current!.flush().then(() => { flushed = true })
    expect(saveCalls).toHaveLength(1) // flush fired the timer immediately

    // P2-11 (Codex): check completion BEFORE resolving the pending save — the
    // ORIGINAL version of this test resolved first, so a flush() that never
    // awaited anything (deleting `await Promise.all([...])` in flush())
    // would still pass, because by the time `flushPromise` was awaited the
    // mock had already settled regardless. Give a bugged flush() a microtask
    // to resolve `flushed` on its own, with the save still pending, and
    // prove it hasn't.
    await Promise.resolve()
    expect(flushed).toBe(false)

    resolveSave({ ok: true })
    await act(async () => { await flushPromise })
    expect(flushed).toBe(true)
    vi.useRealTimers()
  })

  it('awaits an already in-flight save rather than starting a second one', async () => {
    const ref = createRef<SupervisorHandoverPanelHandle>()
    render(<SupervisorHandoverPanel ref={ref} detachmentId="d1" workDate="2026-09-28" initial={[]} />)
    fireEvent.change(screen.getByLabelText(/day shift handover notes/i), { target: { value: 'x' } })
    fireEvent.blur(screen.getByLabelText(/day shift handover notes/i))
    expect(saveCalls).toHaveLength(1) // blur fired it already, in-flight

    let flushed = false
    const flushPromise = ref.current!.flush().then(() => { flushed = true })
    expect(saveCalls).toHaveLength(1) // flush did NOT start a second save
    resolveSave({ ok: true })
    await act(async () => { await flushPromise })
    expect(flushed).toBe(true)
  })

  it('P1-4: serializes two outstanding saves for the same shift — the older one can never resolve after, and overwrite, the newer one', async () => {
    const ref = createRef<SupervisorHandoverPanelHandle>()
    render(<SupervisorHandoverPanel ref={ref} detachmentId="d1" workDate="2026-09-28" initial={[]} />)
    const ta = screen.getByLabelText(/day shift handover notes/i)

    // Save A (blur-fired) starts and is deliberately left pending.
    fireEvent.change(ta, { target: { value: 'Save A text' } })
    fireEvent.blur(ta)
    expect(saveCalls).toHaveLength(1)
    expect(saveCalls[0]).toMatchObject({ notes: 'Save A text' })

    // Save B (the writer kept typing, then blurred again) fires while A is
    // STILL pending — the exact shape this finding describes. Before the
    // fix, `fireSave` called saveHandoverNote a SECOND time immediately
    // (both A and B in flight at once, `dsInFlight.current` now pointing
    // only at B); the fix must queue B behind A instead.
    fireEvent.change(ta, { target: { value: 'Save B text' } })
    fireEvent.blur(ta)
    expect(saveCalls).toHaveLength(1) // B is queued, not started

    // Adversarial order: resolve A LAST relative to when it was fired isn't
    // meaningful here (A is the only one that COULD resolve first — B hasn't
    // started) — which is exactly the property being proven: B cannot start,
    // let alone resolve, before A settles, so B's write can never be
    // clobbered by a slow A landing afterward.
    resolvers[0]({ ok: true })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(saveCalls).toHaveLength(2)
    expect(saveCalls[1]).toMatchObject({ notes: 'Save B text' })

    resolvers[1]({ ok: true })
    await act(async () => { await ref.current!.flush() })
  })

  it('Codex P2 finding 2: a failure that settles BEFORE flush() is called is retried once, and flush() rejects if the retry fails too', async () => {
    const ref = createRef<SupervisorHandoverPanelHandle>()
    render(<SupervisorHandoverPanel ref={ref} detachmentId="d1" workDate="2026-09-28" initial={[]} />)
    const ta = screen.getByLabelText(/day shift handover notes/i)

    fireEvent.change(ta, { target: { value: 'Failed text' } })
    fireEvent.blur(ta)
    expect(saveCalls).toHaveLength(1)

    // The failure settles — and, before this fix, cleared `queueRef.current`
    // — well BEFORE flush() is ever called. This is exactly the gap Codex
    // found: a flush() that only reads the (now-idle) queue sees nothing
    // outstanding and resolves immediately, even though the on-screen text
    // was never actually persisted.
    resolvers[0]({ error: 'network down' })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByText(/network down/i)).toBeInTheDocument()

    let flushError: unknown = null
    const flushPromise = ref.current!.flush().catch((e) => { flushError = e })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(saveCalls).toHaveLength(2) // flush() retried the retained failure once
    expect(saveCalls[1]).toMatchObject({ notes: 'Failed text' })

    resolvers[1]({ error: 'network down' })
    await act(async () => { await flushPromise })
    expect(flushError).not.toBeNull() // the retry failed too — flush() must reject, not resolve
  })

  it('Codex recheck finding 1: a REJECTED save (not a returned { error }) is retained and retried by flush()', async () => {
    const ref = createRef<SupervisorHandoverPanelHandle>()
    render(<SupervisorHandoverPanel ref={ref} detachmentId="d1" workDate="2026-09-28" initial={[]} />)
    const ta = screen.getByLabelText(/day shift handover notes/i)

    fireEvent.change(ta, { target: { value: 'Rejected text' } })
    fireEvent.blur(ta)
    expect(saveCalls).toHaveLength(1)

    rejecters[0](new Error('Failed to fetch'))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByText(/could not save the handover note/i)).toBeInTheDocument()

    let flushed = false
    const flushPromise = ref.current!.flush().then(() => { flushed = true }, () => {})
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(saveCalls).toHaveLength(2) // retried, NOT resolved over unsaved text
    expect(saveCalls[1]).toMatchObject({ notes: 'Rejected text' })
    expect(flushed).toBe(false)

    resolvers[1]({ ok: true })
    await act(async () => { await flushPromise })
    expect(flushed).toBe(true)
  })

  it('Codex recheck finding 1: A returns { error }, newer B REJECTS — flush() retries B, never the older A', async () => {
    const ref = createRef<SupervisorHandoverPanelHandle>()
    render(<SupervisorHandoverPanel ref={ref} detachmentId="d1" workDate="2026-09-28" initial={[]} />)
    const ta = screen.getByLabelText(/day shift handover notes/i)

    fireEvent.change(ta, { target: { value: 'Older A' } })
    fireEvent.blur(ta)
    resolvers[0]({ error: 'Handover note changed since the check — not applied' })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    fireEvent.change(ta, { target: { value: 'Newer B' } })
    fireEvent.blur(ta)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(saveCalls).toHaveLength(2)
    rejecters[1](new Error('Failed to fetch'))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    const flushPromise = ref.current!.flush().catch(() => {})
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(saveCalls).toHaveLength(3)
    expect(saveCalls[2]).toMatchObject({ notes: 'Newer B' }) // never 'Older A'
    resolvers[2]({ ok: true })
    await act(async () => { await flushPromise })
  })

  it('readOnly disables both textareas', () => {
    render(<SupervisorHandoverPanel detachmentId="d1" workDate="2026-09-28" initial={[]} readOnly />)
    expect(screen.getByLabelText(/day shift handover notes/i)).toBeDisabled()
    expect(screen.getByLabelText(/night shift handover notes/i)).toBeDisabled()
  })

  // Pre-existing behaviour preserved by the rewrite (no test covered it before).
  it('autosaves the typed value after the 4s debounce and shows Saving then Saved', async () => {
    vi.useFakeTimers()
    render(<SupervisorHandoverPanel detachmentId="d1" workDate="2026-09-28" initial={[{ shift: 'NS', notes: 'old' }]} />)
    expect(screen.getByLabelText(/night shift handover notes/i)).toHaveValue('old')
    fireEvent.change(screen.getByLabelText(/night shift handover notes/i), { target: { value: 'new' } })
    await act(async () => { vi.advanceTimersByTime(3999) })
    expect(saveCalls).toHaveLength(0)
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(saveCalls).toEqual([{ detachmentId: 'd1', workDate: '2026-09-28', shift: 'NS', notes: 'new' }])
    expect(screen.getByText('Saving…')).toBeInTheDocument()
    resolvers[0]({ ok: true })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByText(/^Saved \d+s ago$/)).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('a returned { error } shows the warning text', async () => {
    render(<SupervisorHandoverPanel detachmentId="d1" workDate="2026-09-28" initial={[]} />)
    const ta = screen.getByLabelText(/day shift handover notes/i)
    fireEvent.change(ta, { target: { value: 'x' } })
    fireEvent.blur(ta)
    resolvers[0]({ error: 'nope' })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByText('⚠ nope')).toBeInTheDocument()
  })

  it("flush() saves under the CURRENT detachment/date props, not the ones from when the text last changed", async () => {
    vi.useFakeTimers()
    const ref = createRef<SupervisorHandoverPanelHandle>()
    const view = render(<SupervisorHandoverPanel ref={ref} detachmentId="d1" workDate="2026-09-28" initial={[]} />)
    fireEvent.change(screen.getByLabelText(/day shift handover notes/i), { target: { value: "carry over" } })
    expect(saveCalls).toHaveLength(0) // debounce still pending

    // Props move on while the text (and so the imperative handle's old deps) stays put.
    view.rerender(<SupervisorHandoverPanel ref={ref} detachmentId="d2" workDate="2026-09-29" initial={[]} />)

    const flushPromise = ref.current!.flush()
    expect(saveCalls).toHaveLength(1)
    expect(saveCalls[0]).toMatchObject({ detachmentId: "d2", workDate: "2026-09-29", shift: "DS", notes: "carry over" })

    resolveSave({ ok: true })
    await act(async () => { await flushPromise })
    vi.useRealTimers()
  })
})
