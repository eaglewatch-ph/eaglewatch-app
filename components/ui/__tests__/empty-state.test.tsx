import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { EmptyState } from '../empty-state'

afterEach(cleanup)

describe('EmptyState', () => {
  // A filtered-out list with no way back looks like lost data.
  it('no-match always offers Clear filters', () => {
    const onClear = vi.fn()
    render(<EmptyState kind="no-match" message="No guards match." onClearFilters={onClear} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('nothing-yet has no Clear filters', () => {
    render(<EmptyState kind="nothing-yet" message="No movements yet." />)
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
    expect(screen.getByText('No movements yet.')).toBeTruthy()
  })
})
