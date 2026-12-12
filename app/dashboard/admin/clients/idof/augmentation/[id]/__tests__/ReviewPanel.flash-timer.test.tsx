import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'

const reviewReport = vi.fn()
vi.mock('../../../(hub)/augmentation/actions', () => ({
  reviewReport: (...a: unknown[]) => reviewReport(...a),
}))

import ReviewPanel from '../ReviewPanel'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks() })

const renderPanel = () => render(<ReviewPanel id="r1" currentStatus="pending" currentNotes="" />)
const save = async () => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /save review/i })) })
}
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })

describe('ReviewPanel flash timer', () => {
  it('a second save within 3 s keeps its message for its full 3 s', async () => {
    reviewReport.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: 'Nope' })
    renderPanel()
    await save()                                   // first message at t = 0
    expect(screen.getByText('Saved')).toBeInTheDocument()
    await advance(2000)
    await save()                                   // second message at t = 2000
    expect(screen.getByText('Nope')).toBeInTheDocument()
    await advance(1500)                            // t = 3500: the first timer's deadline has passed
    expect(screen.getByText('Nope')).toBeInTheDocument()
    await advance(1600)                            // t = 5100: the second message's own 3 s are up
    expect(screen.queryByText('Nope')).toBeNull()
  })

  it('unmounting before 3 s leaves no timer behind, so nothing updates after teardown', async () => {
    reviewReport.mockResolvedValueOnce({ ok: true })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { unmount } = renderPanel()
    await save()
    expect(screen.getByText('Saved')).toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    // A leaked timer would fire setMessage on the unmounted tree (in CI: "window is not defined").
    expect(vi.getTimerCount()).toBe(0)
    await advance(5000)
    expect(errors).not.toHaveBeenCalled()
  })
})
