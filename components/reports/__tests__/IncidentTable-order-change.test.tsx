import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import IncidentTable, { type IncidentRow } from '../IncidentTable'

const NOW = Date.parse('2026-06-20T00:00:00Z')
function row(id: string, det: string): IncidentRow {
  return {
    id, incident_ref: null, risk_category: 'green', incident_type: null,
    incident_date: '2026-06-01T02:00:00Z', created_at: '2026-06-01T02:00:00Z',
    status: 'unresolved', review_status: 'pending', is_resolved: false, resolved_at: null,
    sa_id: null, detachments: { name: det }, security_assistants: null,
  }
}
const props = { showResolved: false, view: 'table' as const, sortStorageKey: 'test.order-change.v1', now: NOW }

beforeEach(() => { localStorage.clear() })

describe('IncidentTable onOrderChange', () => {
  it('reports the sorted order, and again after each re-sort', () => {
    const onOrderChange = vi.fn()
    render(<IncidentTable {...props} rows={[row('a', 'Zeta'), row('b', 'Alpha'), row('c', 'Mid')]} onOrderChange={onOrderChange} />)
    fireEvent.click(screen.getByTitle('Sort by Detachment (ascending)'))
    expect(onOrderChange).toHaveBeenLastCalledWith(['b', 'c', 'a'])
    fireEvent.click(screen.getByTitle('Sort by Detachment (descending)'))
    expect(onOrderChange).toHaveBeenLastCalledWith(['a', 'c', 'b'])
  })

  it('covers every page, not just the 10 rows on screen', () => {
    const onOrderChange = vi.fn()
    const rows = Array.from({ length: 12 }, (_, i) => row(`r${i}`, `D${String(11 - i).padStart(2, '0')}`))
    render(<IncidentTable {...props} rows={rows} onOrderChange={onOrderChange} />)
    fireEvent.click(screen.getByTitle('Sort by Detachment (ascending)'))
    const last = onOrderChange.mock.calls.at(-1)![0] as string[]
    expect(last).toHaveLength(12)
    expect(last[0]).toBe('r11')
    expect(last[11]).toBe('r0')
  })

  it('a re-render with the same order does not report again', () => {
    const onOrderChange = vi.fn()
    const rows = [row('a', 'Zeta'), row('b', 'Alpha')]
    const { rerender } = render(<IncidentTable {...props} rows={rows} onOrderChange={onOrderChange} />)
    const calls = onOrderChange.mock.calls.length
    rerender(<IncidentTable {...props} rows={[...rows]} onOrderChange={onOrderChange} />)
    expect(onOrderChange.mock.calls.length).toBe(calls)
  })
})
