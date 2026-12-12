import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

let search = ''
const writeParams = vi.fn()
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(search) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams }) }))

import DetachmentSecondaryFilters from '../DetachmentSecondaryFilters'

const props = {
  areas: [], cities: [], clients: [], areaCounts: {}, cityCounts: {}, companyCounts: {}, pinnedCount: 0, showMySites: false,
  groups: [{ id: 'g1', name: 'Ayala Properties' }, { id: 'g2', name: 'Metro Retail' }],
  groupCounts: { g1: 12, none: 91 } as Record<string, number>,
}
const applied = () => {
  const sp = new URLSearchParams(search)
  writeParams.mock.calls[0][0](sp)
  return sp
}

beforeEach(() => { search = ''; writeParams.mockReset() })
afterEach(cleanup)

describe('Group filter control', () => {
  it('lists "No group" first, then every group with its site count', () => {
    render(<DetachmentSecondaryFilters {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Group' }))
    const labels = screen.getAllByRole('option').map((o) => o.textContent ?? '')
    expect(labels[0]).toContain('No group')
    expect(labels[0]).toContain('91')
    expect(labels[1]).toContain('Ayala Properties')
    expect(labels[1]).toContain('12')
    expect(labels[2]).toContain('Metro Retail')
  })
  it('choosing a group writes client_group=<id> and resets section pages', () => {
    search = 'operational_page=3&area=NCR'
    render(<DetachmentSecondaryFilters {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Group' }))
    fireEvent.click(screen.getByText('Ayala Properties'))
    expect(writeParams).toHaveBeenCalledTimes(1)
    expect(applied().toString()).toBe('area=NCR&client_group=g1')
  })
  it('choosing "No group" writes client_group=none', () => {
    render(<DetachmentSecondaryFilters {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Group' }))
    fireEvent.click(screen.getByText('No group'))
    expect(applied().get('client_group')).toBe('none')
  })
  it('is hidden while zero Client Groups exist', () => {
    render(<DetachmentSecondaryFilters {...props} groups={[]} hasClientGroups={false} groupCounts={{ none: 90 }} />)
    expect(screen.queryByRole('button', { name: 'Group' })).toBeNull()
  })
  it('stays visible with zero groups when a client_group URL param is active (old bookmark)', () => {
    search = 'client_group=none'
    render(<DetachmentSecondaryFilters {...props} groups={[]} hasClientGroups={false} groupCounts={{ none: 90 }} />)
    expect(screen.getByRole('button', { name: 'Group' })).toHaveTextContent('No group')
  })
  it('reflects the URL value on the control', () => {
    search = 'client_group=none'
    render(<DetachmentSecondaryFilters {...props} />)
    expect(screen.getByRole('button', { name: 'Group' })).toHaveTextContent('No group')
  })
})
