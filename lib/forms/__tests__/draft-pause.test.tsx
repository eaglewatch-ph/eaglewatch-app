// lib/forms/__tests__/draft-pause.test.tsx
//
// DraftPauseContext: while paused (a quick-file panel kept open after ANOTHER account signed in on the same phone) the draft
// hooks neither write nor remove under their latched key; restore-on-mount is unchanged; with no provider nothing changes.
import React, { useRef, type ReactNode } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { useNativeDraft } from '@/lib/forms/use-native-draft'
import { DraftPauseContext } from '@/lib/forms/draft-pause-context'

const KEY = 'ew:draft:v1:test-pause:u1'
const stored = () => { const raw = localStorage.getItem(KEY); return raw ? JSON.parse(raw) : null }

// `paused` is read at each (re)render of the wrapper, so a test flips it and calls rerender().
let paused = false
function Pause({ children }: { children: ReactNode }) {
  return <DraftPauseContext.Provider value={paused}>{children}</DraftPauseContext.Provider>
}

beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); paused = false })
afterEach(() => { vi.useRealTimers() })

describe('useControlledDraft under DraftPauseContext', () => {
  const setup = () => renderHook(
    ({ value }) => useControlledDraft(value, { storageKey: KEY }),
    { initialProps: { value: { reason: '' } }, wrapper: Pause },
  )

  it('paused: text typed after the pause is not written', async () => {
    paused = true
    const { rerender } = setup()
    rerender({ value: { reason: 'typed during the other account' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(stored()).toBeNull()
  })

  it('a debounce timer queued BEFORE the pause is cancelled by it', async () => {
    const { rerender } = setup()
    rerender({ value: { reason: 'typed before the switch' } })
    await act(async () => { vi.advanceTimersByTime(200) }) // timer pending, not yet fired
    paused = true
    rerender({ value: { reason: 'typed before the switch' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(stored()).toBeNull()
  })

  it('paused: clear() leaves the stored draft in place', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { reason: 'first account draft' } }))
    paused = true
    const { result } = setup()
    await act(async () => { result.current.clear() })
    expect(stored().data).toEqual({ reason: 'first account draft' })
  })

  it('a clear() captured BEFORE the pause and called after it leaves the stored draft in place', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { reason: 'first account draft' } }))
    const { result, rerender } = setup()
    const clearFromBeforeThePause = result.current.clear // what a consumer holds across an awaited action
    paused = true
    rerender({ value: { reason: '' } })
    await act(async () => { clearFromBeforeThePause() })
    expect(stored().data).toEqual({ reason: 'first account draft' })
  })

  // #776: a waiting edit must reach storage before a queued report copies the draft; a pause must still drop it.
  it('flush() writes a waiting edit at once, and writes nothing after a pause', async () => {
    const { rerender, result } = setup()
    rerender({ value: { reason: 'typed' } })
    await act(async () => { result.current.flush() })
    expect(stored().data).toEqual({ reason: 'typed' })
    rerender({ value: { reason: 'typed before the switch' } })
    paused = true
    rerender({ value: { reason: 'typed before the switch' } })
    await act(async () => { result.current.flush() })
    expect(stored().data).toEqual({ reason: 'typed' })
  })

  it('paused: restore on mount is unchanged', () => {
    const savedAt = Date.now() - 5000
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt, data: { reason: 'first account draft' } }))
    paused = true
    const { result } = setup()
    expect(result.current.restored).toEqual({ reason: 'first account draft' })
    expect(result.current.restoredAt).toBe(savedAt)
  })

  it('lifting the pause: autosave and clear() work again', async () => {
    paused = true
    const { rerender, result } = setup()
    rerender({ value: { reason: 'first' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(stored()).toBeNull()
    paused = false
    rerender({ value: { reason: 'second' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(stored().data).toEqual({ reason: 'second' })
    await act(async () => { result.current.clear() })
    expect(stored()).toBeNull()
  })

  it('no provider: not paused (writes as before)', async () => {
    const { rerender } = renderHook(({ value }) => useControlledDraft(value, { storageKey: KEY }), { initialProps: { value: { reason: '' } } })
    rerender({ value: { reason: 'typed' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(stored().data).toEqual({ reason: 'typed' })
  })
})

describe('useNativeDraft under DraftPauseContext', () => {
  function Form() {
    const formRef = useRef<HTMLFormElement>(null)
    const { clear, discard } = useNativeDraft(formRef, { storageKey: KEY })
    return (
      <form ref={formRef}>
        <textarea name="notes" defaultValue="" data-testid="notes" />
        <button type="button" data-testid="clear" onClick={clear}>clear</button>
        <button type="button" data-testid="discard" onClick={discard}>discard</button>
      </form>
    )
  }
  const ui = () => <Pause><Form /></Pause> // a fresh element per call, or rerender() bails out

  it('paused: typing is not written', async () => {
    paused = true
    render(ui())
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'typed during the other account' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(stored()).toBeNull()
  })

  it('a debounce timer queued BEFORE the pause is cancelled by it', async () => {
    const view = render(ui())
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'typed before the switch' } })
    await act(async () => { vi.advanceTimersByTime(200) })
    paused = true
    view.rerender(ui())
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(stored()).toBeNull()
  })

  it('paused: clear() and discard() leave the stored draft in place', () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { notes: 'first account draft' } }))
    paused = true
    render(ui())
    fireEvent.click(screen.getByTestId('clear'))
    fireEvent.click(screen.getByTestId('discard'))
    expect(stored().data).toEqual({ notes: 'first account draft' })
  })

  it('a clear() / discard() captured BEFORE the pause and called after it leave the stored draft in place', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { notes: 'first account draft' } }))
    let held: { clear: () => void; discard: () => void } | null = null
    function Holder() {
      const formRef = useRef<HTMLFormElement>(null)
      const d = useNativeDraft(formRef, { storageKey: KEY })
      if (!held || !paused) held = d // keep the callbacks of the last UNPAUSED render
      return <form ref={formRef}><textarea name="notes" defaultValue="" /></form>
    }
    const view = render(<Pause><Holder /></Pause>)
    paused = true
    view.rerender(<Pause><Holder /></Pause>)
    await act(async () => { held!.clear() })
    expect(stored().data).toEqual({ notes: 'first account draft' })
    await act(async () => { held!.discard() })
    expect(stored().data).toEqual({ notes: 'first account draft' })
  })

  it('paused: restore on mount is unchanged', () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { notes: 'first account draft' } }))
    paused = true
    render(ui())
    expect((screen.getByTestId('notes') as HTMLTextAreaElement).value).toBe('first account draft')
  })

  it('lifting the pause: typing is written again', async () => {
    paused = true
    const view = render(ui())
    paused = false
    view.rerender(ui())
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'back as the first account' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(stored().data.notes).toBe('back as the first account')
  })
})
