import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import CopyLinkButton from '@/components/CopyLinkButton'

const writeText = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

const renderButton = () => render(<CopyLinkButton path="/dashboard/x" label="Movement link" />)
const copy = async () => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /copy movement link/i })) })
}
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })
// The check icon replaces the link icon while the copied state is showing.
const showsCopied = (container: HTMLElement) => container.querySelector('.text-green-600') !== null

describe('CopyLinkButton flash timer', () => {
  it('a second copy within 1.2 s keeps the copied state for its own full 1.2 s', async () => {
    const { container } = renderButton()
    await copy()                                   // first copy at t = 0
    expect(showsCopied(container)).toBe(true)
    await advance(800)
    await copy()                                   // second copy at t = 800
    await advance(1000)                            // t = 1800: first timer's deadline (1200) has passed
    expect(showsCopied(container)).toBe(true)
    await advance(200)                             // t = 2000: second copy's own 1200 ms are up
    expect(showsCopied(container)).toBe(false)
  })

  it('unmounting before 1.2 s leaves no timer behind', async () => {
    const { container, unmount } = renderButton()
    await copy()
    expect(showsCopied(container)).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
