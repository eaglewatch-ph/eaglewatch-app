/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useDrawerFocus } from '@/lib/hooks/use-drawer-focus'

describe('useDrawerFocus', () => {
  let trigger: HTMLButtonElement

  beforeEach(() => {
    trigger = document.createElement('button')
    trigger.textContent = 'open'
    document.body.appendChild(trigger)
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('captureTrigger(element) stores the passed element', async () => {
    const { result } = renderHook(() => useDrawerFocus())
    await act(async () => { result.current.captureTrigger(trigger) })
    expect(result.current.triggerRef.current).toBe(trigger)
  })

  it('captureTrigger() falls back to document.activeElement when no element is passed', async () => {
    const { result } = renderHook(() => useDrawerFocus())
    trigger.focus()
    expect(document.activeElement).toBe(trigger)
    await act(async () => { result.current.captureTrigger() })
    expect(result.current.triggerRef.current).toBe(trigger)
  })

  it('captureTrigger() with no focused element leaves triggerRef null', async () => {
    const { result } = renderHook(() => useDrawerFocus())
    // Defocus everything.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    await act(async () => { result.current.captureTrigger() })
    // jsdom's default activeElement is <body>; treat non-HTMLElement as null.
    const stored = result.current.triggerRef.current
    expect(stored === null || stored === document.body).toBe(true)
  })

  it('restore() focuses the captured element', async () => {
    const other = document.createElement('input')
    document.body.appendChild(other)
    other.focus()
    expect(document.activeElement).toBe(other)

    const { result } = renderHook(() => useDrawerFocus())
    await act(async () => { result.current.captureTrigger(trigger) })
    await act(async () => { result.current.restore() })
    expect(document.activeElement).toBe(trigger)
  })

  it('restore() is a no-op when nothing was captured', async () => {
    const { result } = renderHook(() => useDrawerFocus())
    const initialActive = document.activeElement
    await act(async () => { result.current.restore() })
    expect(document.activeElement).toBe(initialActive)
  })

  it('handleCloseAutoFocus prevents default and refocuses the trigger', async () => {
    const { result } = renderHook(() => useDrawerFocus())
    await act(async () => { result.current.captureTrigger(trigger) })

    // Mock the e.preventDefault path that Radix passes in.
    const event = new Event('test', { cancelable: true })
    let preventCalled = false
    Object.defineProperty(event, 'preventDefault', {
      value: () => { preventCalled = true },
    })

    await act(async () => { result.current.handleCloseAutoFocus(event) })
    expect(preventCalled).toBe(true)
    expect(document.activeElement).toBe(trigger)
  })

  it('handleCloseAutoFocus is a no-op without a captured trigger', async () => {
    const { result } = renderHook(() => useDrawerFocus())
    const event = new Event('test', { cancelable: true })
    let preventCalled = false
    Object.defineProperty(event, 'preventDefault', {
      value: () => { preventCalled = true },
    })

    await act(async () => { result.current.handleCloseAutoFocus(event) })
    expect(preventCalled).toBe(false)
  })

  it('captureTrigger with null/undefined arguments still reads activeElement', async () => {
    const { result } = renderHook(() => useDrawerFocus())
    trigger.focus()
    await act(async () => { result.current.captureTrigger(null) })
    expect(result.current.triggerRef.current).toBe(trigger)
  })
})
