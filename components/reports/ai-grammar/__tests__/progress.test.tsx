// components/reports/ai-grammar/__tests__/progress.test.tsx
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, renderHook, screen, act } from '@testing-library/react'
import { AiCheckingBar, ElapsedSeconds, SLOW_AFTER_SECONDS, getTick, useElapsedSeconds } from '../progress'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

function Probe({ token, id }: { token: string | null; id: string }) {
  return <span data-testid={id}>{useElapsedSeconds(token)}</span>
}

describe('AiCheckingBar', () => {
  it('is an indeterminate progressbar: labelled, no aria-value*', () => {
    render(<AiCheckingBar />)
    const bar = screen.getByRole('progressbar', { name: 'AI is checking the wording' })
    expect(bar.hasAttribute('aria-valuenow')).toBe(false)
    expect(bar.hasAttribute('aria-valuemin')).toBe(false)
    expect(bar.hasAttribute('aria-valuemax')).toBe(false)
    expect(bar.className).toContain('h-1.5')
  })
  it('compact uses h-1 and a custom label', () => {
    render(<AiCheckingBar compact label="Checking" />)
    const bar = screen.getByRole('progressbar', { name: 'Checking' })
    expect(bar.classList.contains('h-1')).toBe(true)
    expect(bar.classList.contains('h-1.5')).toBe(false)
  })
  // MUTATION: drop motion-reduce:animate-none (or the motion-safe: gate) -> red.
  it('animates only under motion-safe and is still, full-width under motion-reduce', () => {
    render(<AiCheckingBar />)
    const inner = screen.getByRole('progressbar').firstElementChild as HTMLElement
    expect(inner.className).toContain('motion-safe:animate-ai-indeterminate')
    expect(inner.className).toContain('motion-reduce:animate-none')
    expect(inner.className).toContain('motion-reduce:w-full')
  })
})

describe('ElapsedSeconds', () => {
  it('renders nothing below one second and "5s" at 5', () => {
    const { container, rerender } = render(<ElapsedSeconds seconds={0} />)
    expect(container.innerHTML).toBe('')
    rerender(<ElapsedSeconds seconds={5} />)
    expect(container.querySelector('[data-ai-elapsed]')!.textContent).toBe('5s')
  })
  it('exports the slow threshold', () => { expect(SLOW_AFTER_SECONDS).toBe(20) })
})

describe('useElapsedSeconds', () => {
  // MUTATION: make the start mark 0 instead of `now` -> the second case (a token change) goes red.
  it('counts from 0 and restarts when the token changes', async () => {
    const { result, rerender } = renderHook(({ t }) => useElapsedSeconds(t), { initialProps: { t: 'a' as string | null } })
    expect(result.current).toBe(0)
    await act(async () => { vi.advanceTimersByTime(3000) })
    expect(result.current).toBe(3)
    rerender({ t: 'b' })
    expect(result.current).toBe(0)
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(result.current).toBe(2)
  })
  it('a null token is 0 and runs no interval', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval')
    const { result } = renderHook(() => useElapsedSeconds(null))
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(result.current).toBe(0)
    expect(setSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('going back to null returns 0 and stops the interval', async () => {
    const { result, rerender } = renderHook(({ t }) => useElapsedSeconds(t), { initialProps: { t: 'a' as string | null } })
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(result.current).toBe(2)
    rerender({ t: null })
    expect(result.current).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
  // MUTATION: start one interval per subscriber -> setInterval called 3 times -> red.
  it('three active panels share ONE interval; it clears when the last leaves and a fresh mount starts a new one', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval')
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')
    const view = render(<><Probe id="a" token="x" /><Probe id="b" token="y" /><Probe id="c" token="z" /></>)
    expect(setSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    await act(async () => { vi.advanceTimersByTime(4000) })
    for (const id of ['a', 'b', 'c']) expect(screen.getByTestId(id).textContent).toBe('4')
    const before = getTick()
    view.unmount()
    expect(clearSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(getTick()).toBe(before)             // tick keeps its value when the interval stops
    render(<Probe id="d" token="w" />)
    expect(setSpy).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
  })
  it('unmounting mid-count leaves no timer', async () => {
    const view = render(<Probe id="a" token="x" />)
    await act(async () => { vi.advanceTimersByTime(1500) })
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
