import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

let search = ''
const writeParams = vi.fn()
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(search) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams }) }))

import DetachmentSecondaryFilters from '../DetachmentSecondaryFilters'

const props = { areas: [], cities: [], clients: [], areaCounts: {}, cityCounts: {}, companyCounts: {}, groups: [], groupCounts: {}, pinnedCount: 0, showMySites: false }
/** Run the callback the control handed to writeParams against the current query string and return the result. */
const applied = () => {
  const sp = new URLSearchParams(search)
  writeParams.mock.calls[0][0](sp)
  return sp
}

beforeEach(() => { search = ''; writeParams.mockReset() })
afterEach(cleanup)

describe('Main / Sub filter control', () => {
  it('choosing "Sub-detachments" writes relation=sub (a navigating write — the server reads it) and resets section pages', () => {
    search = 'operational_page=3&area=NCR'
    render(<DetachmentSecondaryFilters {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Main / Sub' }))
    fireEvent.click(screen.getByText('Sub-detachments'))
    expect(writeParams).toHaveBeenCalledTimes(1)
    expect(writeParams.mock.calls[0][1]).toBeUndefined() // no { shallow: true }
    expect(applied().toString()).toBe('area=NCR&relation=sub')
  })
  it('choosing "Main detachments" writes relation=main', () => {
    render(<DetachmentSecondaryFilters {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Main / Sub' }))
    fireEvent.click(screen.getByText('Main detachments'))
    expect(applied().get('relation')).toBe('main')
  })
  it('reflects the URL value on the control', () => {
    search = 'relation=sub'
    render(<DetachmentSecondaryFilters {...props} />)
    expect(screen.getByRole('button', { name: 'Main / Sub' })).toHaveTextContent('Sub-detachments')
  })
})
