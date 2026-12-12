import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import DetachmentTargetsClient, { type TargetRowData } from './DetachmentTargetsClient'

vi.mock('./actions', () => ({
  clearAllDetachmentTargets: vi.fn(),
  clearDetachmentTarget: vi.fn(),
  importDetachmentTargetsCsv: vi.fn(),
  saveDetachmentTarget: vi.fn(),
  seedDetachmentTargets: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

// 60 detachments, backlog descending, so the default sort is d-001 … d-060 and d-040 sits on page 2 of 3.
const ROWS: TargetRowData[] = Array.from({ length: 60 }, (_, i) => {
  const n = String(i + 1).padStart(3, '0')
  return {
    detachmentId: `d-${n}`, detachmentName: `Site ${n}`, backlog: 1000 - i, guards: 5,
    target: i % 2 === 0 ? 500 : null, targetMonth: i % 2 === 0 ? '2026-12' : null,
  }
})

const scrollIntoView = vi.fn()
/** replaceState, not `location.hash =`: assigning the hash queues a real hashchange event that would fire again later and re-reveal. */
const setHash = (h: string) => window.history.replaceState(null, '', h)

function renderIt(canEdit: boolean) {
  return render(<DetachmentTargetsClient rows={ROWS} canEdit={canEdit} defaultMonth="2026-11" today="2026-11-11" />)
}
const row = (id: string) => document.getElementById(`det-${id}`)
const pageText = () => screen.getByText(/Page \d+ of \d+/).textContent

beforeEach(() => {
  scrollIntoView.mockReset()
  Element.prototype.scrollIntoView = scrollIntoView
  window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files/targets')
})
afterEach(() => { vi.useRealTimers() })

describe('targets table rows', () => {
  it('each row carries id="det-<detachmentId>"', () => {
    renderIt(false)
    expect(row('d-001')).not.toBeNull()
    expect(row('d-001')!.tagName).toBe('TR')
    expect(row('d-025')).not.toBeNull()
    expect(row('d-026')).toBeNull() // page 2 is not rendered yet
  })
})

describe('#det-<id> deep link', () => {
  it('on load jumps to the page holding the row, scrolls it into view and rings it, then the ring fades', async () => {
    vi.useFakeTimers()
    setHash('#det-d-040')
    renderIt(false)
    expect(pageText()).toMatch(/Page 2 of 3/)
    const el = row('d-040')!
    expect(el).not.toBeNull()
    expect(el).toHaveAttribute('data-highlighted', 'true')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.contexts[0]).toBe(el)
    await act(async () => { vi.advanceTimersByTime(2100) })
    expect(el).not.toHaveAttribute('data-highlighted')
  })

  it('a viewer gets scroll + ring only: no editor opens and nothing is focused', () => {
    setHash('#det-d-040')
    renderIt(false)
    expect(row('d-040')).toHaveAttribute('data-highlighted', 'true')
    expect(screen.queryByLabelText('Target for Site 040')).toBeNull()
    expect(row('d-040')!.contains(document.activeElement)).toBe(false)
  })

  it('an editor opens the row\'s editor and focuses its target input', () => {
    setHash('#det-d-040')
    renderIt(true)
    const input = screen.getByLabelText('Target for Site 040')
    expect(row('d-040')!.contains(input)).toBe(true)
    expect(input).toHaveFocus()
  })

  it('clears a search that hides the row before jumping to it', async () => {
    renderIt(true)
    fireEvent.change(screen.getByLabelText('Find a detachment'), { target: { value: 'Site 001' } })
    expect(row('d-040')).toBeNull()
    await act(async () => {
      setHash('#det-d-040')
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(screen.getByLabelText('Find a detachment')).toHaveValue('')
    expect(pageText()).toMatch(/Page 2 of 3/)
    expect(screen.getByLabelText('Target for Site 040')).toHaveFocus()
  })

  it('follows a later hashchange to another page', async () => {
    setHash('#det-d-040')
    renderIt(false)
    scrollIntoView.mockClear()
    await act(async () => {
      setHash('#det-d-055')
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(pageText()).toMatch(/Page 3 of 3/)
    expect(row('d-055')).toHaveAttribute('data-highlighted', 'true')
    expect(scrollIntoView).toHaveBeenCalled()
  })

  it('an unknown id (or a non-detachment hash) is a no-op', async () => {
    setHash('#det-does-not-exist')
    renderIt(true)
    expect(pageText()).toMatch(/Page 1 of 3/)
    expect(document.querySelector('[data-highlighted]')).toBeNull()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(screen.queryByLabelText(/^Target for /)).toBeNull()
    await act(async () => {
      setHash('#something-else')
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('does not re-open the editor when the rows refresh after a save while the hash is still in the URL', () => {
    setHash('#det-d-040')
    const { rerender } = renderIt(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Target for Site 040')).toBeNull()
    scrollIntoView.mockClear()
    rerender(<DetachmentTargetsClient rows={ROWS.map((r) => ({ ...r }))} canEdit defaultMonth="2026-11" today="2026-11-11" />)
    expect(screen.queryByLabelText('Target for Site 040')).toBeNull()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })
})
