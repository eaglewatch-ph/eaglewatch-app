// Clear filters must empty the search box and drop a search write that was still waiting (or already sent).
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsSearch } from './SettingsSearch'
import { FILTERS_CLEARED_EVENT } from './SettingsResultBar'

const { writeParams } = vi.hoisted(() => ({ writeParams: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams }) }))

beforeEach(() => { vi.useFakeTimers(); writeParams.mockClear() })
afterEach(() => { cleanup(); vi.useRealTimers() })

function type(text: string) {
  fireEvent.change(screen.getByLabelText('Search'), { target: { value: text } })
}

describe('SettingsSearch + Clear filters', () => {
  // Without it the box keeps "abc" and the pending timer writes ?q=abc straight back after the filters were cleared.
  it('empties the box and cancels the pending write', async () => {
    render(<SettingsSearch current="" />)
    type('abc')
    await act(async () => { window.dispatchEvent(new Event(FILTERS_CLEARED_EVENT)) })
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(screen.getByLabelText('Search')).toHaveValue('')
    expect(writeParams).not.toHaveBeenCalled()
  })

  // Without it the late landing of the sent "abc" is read as Back and put into the box after Clear emptied it.
  it('keeps the box empty when the search it already sent lands after Clear', async () => {
    const { rerender } = render(<SettingsSearch current="" />)
    type('abc')
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(writeParams).toHaveBeenCalledTimes(1)
    await act(async () => { window.dispatchEvent(new Event(FILTERS_CLEARED_EVENT)) })
    rerender(<SettingsSearch current="abc" />)
    expect(screen.getByLabelText('Search')).toHaveValue('')
    rerender(<SettingsSearch current="" />)
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(screen.getByLabelText('Search')).toHaveValue('')
    expect(writeParams).toHaveBeenCalledTimes(1)
  })
})
