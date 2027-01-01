// lib/forms/__tests__/use-native-draft.test.tsx
import React, { useRef } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, screen, act } from '@testing-library/react'
import { useNativeDraft } from '@/lib/forms/use-native-draft'

const KEY = 'ew:draft:v1:test-native:u1'

function TestForm({ enabled = true }: { enabled?: boolean }) {
  const formRef = useRef<HTMLFormElement>(null)
  const { restoredAt, discard, clear, flush } = useNativeDraft(formRef, {
    storageKey: KEY,
    exclude: ['per_form_excluded'],
    enabled,
  })
  return (
    <form ref={formRef} data-testid="form">
      {restoredAt !== null && <div data-testid="banner">restored</div>}
      <textarea name="notes" defaultValue="" data-testid="notes" />
      <input name="title" defaultValue="server default" data-testid="title" />
      <input type="checkbox" name="flag" data-testid="flag" />
      <input type="radio" name="kind" value="a" data-testid="kind-a" />
      <input type="radio" name="kind" value="b" data-testid="kind-b" />
      <input name="_picker_internal" defaultValue="internal" />
      <input name="latitude" defaultValue="14.5" />
      <input name="per_form_excluded" defaultValue="secret" />
      <button type="button" data-testid="discard" onClick={discard}>discard</button>
      <button type="button" data-testid="clear" onClick={clear}>clear</button>
      <button type="button" data-testid="flush" onClick={() => flush()}>flush</button>
      <button type="button" data-testid="submit-flush" onClick={() => flush(true)}>flush at submit</button>
    </form>
  )
}

describe('useNativeDraft', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('saves on input (debounced), dropping excluded / _-prefixed / default-excluded names', async () => {
    render(<TestForm />)
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'typed note' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    const stored = JSON.parse(localStorage.getItem(KEY)!)
    expect(stored.data.notes).toBe('typed note')
    expect(stored.data.title).toBe('server default') // non-empty defaults captured too
    expect(stored.data).not.toHaveProperty('_picker_internal')
    expect(stored.data).not.toHaveProperty('latitude')           // DEFAULT_DRAFT_EXCLUDES
    expect(stored.data).not.toHaveProperty('per_form_excluded')  // opts.exclude
  })

  it('captures checkbox state explicitly (checked → "on", unchecked → false)', async () => {
    render(<TestForm />)
    fireEvent.click(screen.getByTestId('flag')) // check it
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(JSON.parse(localStorage.getItem(KEY)!).data.flag).toBe('on')
    fireEvent.click(screen.getByTestId('flag')) // uncheck — must overwrite as false
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(JSON.parse(localStorage.getItem(KEY)!).data.flag).toBe(false)
  })

  it('does not write when the form is pristine (all empty-ish)', async () => {
    render(
      <form>
        {/* a separate pristine form: no defaults, nothing typed */}
      </form>,
    )
    function Pristine() {
      const ref = useRef<HTMLFormElement>(null)
      useNativeDraft(ref, { storageKey: 'ew:draft:v1:pristine:u1' })
      return (
        <form ref={ref}>
          <textarea name="notes" data-testid="pristine-notes" />
        </form>
      )
    }
    render(<Pristine />)
    fireEvent.input(screen.getByTestId('pristine-notes'), { target: { value: ' ' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(localStorage.getItem('ew:draft:v1:pristine:u1')).toBeNull()
  })

  it('restores text, checkbox, and radio on mount and sets restoredAt', () => {
    const savedAt = Date.now() - 60_000
    localStorage.setItem(KEY, JSON.stringify({
      v: 1, savedAt,
      data: { notes: 'draft note', title: 'draft title', flag: 'on', kind: 'b' },
    }))
    render(<TestForm />)
    expect((screen.getByTestId('notes') as HTMLTextAreaElement).value).toBe('draft note')
    expect((screen.getByTestId('title') as HTMLInputElement).value).toBe('draft title')
    expect((screen.getByTestId('flag') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByTestId('kind-b') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByTestId('banner')).toBeTruthy()
  })

  it('restore unchecks a default-checked checkbox when the draft says false', () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { flag: false, notes: 'x' } }))
    function Checked() {
      const ref = useRef<HTMLFormElement>(null)
      useNativeDraft(ref, { storageKey: KEY })
      return (
        <form ref={ref}>
          <textarea name="notes" />
          <input type="checkbox" name="flag" defaultChecked data-testid="flag2" />
        </form>
      )
    }
    render(<Checked />)
    expect((screen.getByTestId('flag2') as HTMLInputElement).checked).toBe(false)
  })

  it('discard removes the draft, resets the form to defaults, and hides the banner', () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { notes: 'draft', title: 'draft title' } }))
    render(<TestForm />)
    expect((screen.getByTestId('title') as HTMLInputElement).value).toBe('draft title')
    fireEvent.click(screen.getByTestId('discard'))
    expect(localStorage.getItem(KEY)).toBeNull()
    expect((screen.getByTestId('title') as HTMLInputElement).value).toBe('server default')
    expect(screen.queryByTestId('banner')).toBeNull()
  })

  it('clear removes the draft and cancels a pending debounced write', async () => {
    render(<TestForm />)
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'about to clear' } })
    fireEvent.click(screen.getByTestId('clear')) // before debounce fires
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('enabled:false suppresses restore and save', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { notes: 'should not appear' } }))
    render(<TestForm enabled={false} />)
    expect((screen.getByTestId('notes') as HTMLTextAreaElement).value).toBe('')
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'typed' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(JSON.parse(localStorage.getItem(KEY)!).data.notes).toBe('should not appear')
  })

  // MUTATION: make flush() a no-op → this goes red.
  it('flush writes a pending debounced edit immediately, even once the controls are disabled', () => {
    render(<TestForm />)
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'last-second edit' } })
    expect(localStorage.getItem(KEY)).toBeNull() // still inside the debounce window
    fireEvent.click(screen.getByTestId('flush'))
    expect(JSON.parse(localStorage.getItem(KEY)!).data.notes).toBe('last-second edit')
  })

  // #776: every tab shares the slot. The text on screen at Submit travels in the report, so it must not replace another tab's,
  // neither at the flush nor from the timer that was waiting.
  it('the flush at Submit leaves another tab\'s draft and drops the waiting autosave', async () => {
    render(<TestForm />)
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'this tab' } })
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { notes: 'other tab' } }))
    fireEvent.click(screen.getByTestId('submit-flush'))
    expect(JSON.parse(localStorage.getItem(KEY)!).data.notes).toBe('other tab')
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(JSON.parse(localStorage.getItem(KEY)!).data.notes).toBe('other tab')
  })

  // MUTATION: make flush() write unconditionally (drop the pending-timer guard) → this goes red.
  it('flush with nothing pending writes nothing', () => {
    render(<TestForm />)
    fireEvent.click(screen.getByTestId('flush'))
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  // MUTATION: drop clearTimeout/timer reset in flush() → the old timer fires a second write and this goes red.
  it('after flush the old debounce timer does not fire again', async () => {
    render(<TestForm />)
    fireEvent.input(screen.getByTestId('notes'), { target: { value: 'first' } })
    fireEvent.click(screen.getByTestId('flush'))
    // Change storage behind the hook's back: a surviving timer would overwrite it.
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: 1, data: { notes: 'sentinel' } }))
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(JSON.parse(localStorage.getItem(KEY)!).data.notes).toBe('sentinel')
  })
})
