// __tests__/components/admin/queue-page/SelectAllMatchingBanner.test.tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import SelectAllMatchingBanner from '@/components/admin/queue-page/SelectAllMatchingBanner'

const cfg = { totalMatching: 1860, filter: { status: 'active' }, filterSummary: 'Active', noun: 'guard' }

describe('SelectAllMatchingBanner', () => {
  it('renders nothing without a selectAllMatching config', () => {
    const { container } = render(
      <SelectAllMatchingBanner
        selectionMode="ids" pickedCount={10} effectiveCount={10}
        selectAllMatching={undefined} onEnterFilterMode={() => {}} onExit={() => {}}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('offers escalation in ids-mode when more rows match than are picked', () => {
    const onEnter = vi.fn()
    render(
      <SelectAllMatchingBanner
        selectionMode="ids" pickedCount={10} effectiveCount={10}
        selectAllMatching={cfg} onEnterFilterMode={onEnter} onExit={() => {}}
      />,
    )
    const btn = screen.getByRole('button', { name: /select all 1860 guards matching/i })
    fireEvent.click(btn)
    // the captured membership key rides along so the shell can tell when the page's membership changes
    expect(onEnter).toHaveBeenCalledWith({
      filter: { status: 'active' }, totalMatching: 1860, filterSummary: 'Active', noun: 'guard',
      membershipKey: '{"status":"active"}',
    })
  })

  it('captures the consumer\'s own membershipKey when it supplies one', () => {
    const onEnter = vi.fn()
    render(
      <SelectAllMatchingBanner
        selectionMode="ids" pickedCount={10} effectiveCount={10}
        selectAllMatching={{ ...cfg, filter: { status: 'active', sort: 'name:asc' }, membershipKey: 'status=active' }}
        onEnterFilterMode={onEnter} onExit={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /select all 1860 guards matching/i }))
    expect(onEnter.mock.calls[0][0].membershipKey).toBe('status=active')
  })

  it('does not offer escalation when picked already covers all matching', () => {
    render(
      <SelectAllMatchingBanner
        selectionMode="ids" pickedCount={1860} effectiveCount={1860}
        selectAllMatching={cfg} onEnterFilterMode={() => {}} onExit={() => {}}
      />,
    )
    expect(screen.queryByRole('button', { name: /select all/i })).toBeNull()
  })

  it('shows the live summary + back control in filter-mode', () => {
    const onExit = vi.fn()
    render(
      <SelectAllMatchingBanner
        selectionMode="filter" pickedCount={0} effectiveCount={1858}
        selectAllMatching={cfg} onEnterFilterMode={() => {}} onExit={onExit}
      />,
    )
    expect(screen.getByText(/All 1858 guards matching .* selected/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /clear selection/i }))
    expect(onExit).toHaveBeenCalled()
  })
})
