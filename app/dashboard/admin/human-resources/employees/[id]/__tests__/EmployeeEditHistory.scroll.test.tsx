import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, cleanup, act } from '@testing-library/react'

import EmployeeEditHistory, { EditHistoryServedContext } from '../EmployeeEditHistory'

const scrollIntoView = vi.fn()
const renderPanel = () => render(<EmployeeEditHistory employeeId="e1" page={{ ok: true, entries: [], nextCursor: null }} />)
// Stands in for EmployeeProfile, which stays mounted while the Overview tab (and this panel) remounts.
const renderPanelInProfile = (served: { current: boolean }) =>
  render(
    <EditHistoryServedContext.Provider value={served}>
      <EmployeeEditHistory employeeId="e1" page={{ ok: true, entries: [], nextCursor: null }} />
    </EditHistoryServedContext.Provider>,
  )

beforeEach(() => {
  vi.useFakeTimers()
  Element.prototype.scrollIntoView = scrollIntoView
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
  window.history.replaceState(null, '', window.location.pathname + window.location.search)
})

// Failure caught: the Manage Users link opens the panel but leaves the page at the top (~1,400 px above it).
describe('EmployeeEditHistory #edit-history deep link', () => {
  it('opens the panel and scrolls its summary into view when the hash asks for it', async () => {
    // A reload or copied link arrives with the fragment already in the URL and fires no hashchange; replaceState reproduces that.
    window.history.replaceState(null, '', '#edit-history')
    const { container } = renderPanel()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(container.querySelector('details')?.open).toBe(true)
    expect(scrollIntoView).toHaveBeenCalled()
    const summary = container.querySelector('#edit-history')
    expect(summary).not.toBeNull()
    for (const ctx of scrollIntoView.mock.contexts) expect(ctx).toBe(summary)
  })

  it('does not scroll when the hash is absent', async () => {
    const { container } = renderPanel()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(container.querySelector('details')?.open).toBe(false)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  // Failure caught: the panel strips #edit-history once opened, so a reload or the URL copied into a new tab opens the profile with
  // Edit history collapsed.
  it('keeps #edit-history in the URL after the panel opens', async () => {
    // A reload or copied link arrives with the fragment already in the URL and fires no hashchange; replaceState reproduces that.
    window.history.replaceState(null, '', '#edit-history')
    const { container } = renderPanel()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(container.querySelector('details')?.open).toBe(true)
    expect(window.location.hash).toBe('#edit-history')
  })

  // Failure caught: returning to Overview (panel remounts, URL still ends in #edit-history) yanks the page down to Edit history again.
  it('a remount within the same profile after the ask was served does not scroll again', async () => {
    // A reload or copied link arrives with the fragment already in the URL and fires no hashchange; replaceState reproduces that.
    window.history.replaceState(null, '', '#edit-history')
    const served = { current: false }
    const first = renderPanelInProfile(served)
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(scrollIntoView).toHaveBeenCalled()
    first.unmount()
    scrollIntoView.mockClear()
    const second = renderPanelInProfile(served)
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(second.container.querySelector('details')?.open).toBe(false)
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(window.location.hash).toBe('#edit-history')
  })

  // Failure caught: a link click on an already-mounted profile (hashchange) is swallowed because an earlier arrival was served.
  it('a hashchange ask is served again even after an earlier arrival was served', async () => {
    const served = { current: true }
    const { container } = renderPanelInProfile(served)
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(scrollIntoView).not.toHaveBeenCalled()
    window.location.hash = '#edit-history'
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(container.querySelector('details')?.open).toBe(true)
    expect(scrollIntoView).toHaveBeenCalled()
    expect(window.location.hash).toBe('#edit-history')
  })
})
