/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { NotableChanges } from '../NotableChanges'

const props = { insights: [], onCompare: vi.fn(), onDrill: vi.fn() }

describe('NotableChanges with no earlier data', () => {
  it('says so instead of offering the toggle or claiming nothing unusual', () => {
    render(<NotableChanges {...props} comparing noPriorData />)
    expect(screen.getByText(/no earlier data to compare/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /turn comparison on/i })).toBeNull()
    expect(screen.queryByText(/nothing unusual/i)).toBeNull()
  })
  it('an ordinary comparison with no insights keeps its all-clear line', () => {
    render(<NotableChanges {...props} comparing />)
    expect(screen.getByText(/nothing unusual/i)).toBeTruthy()
  })
  it('not comparing still offers the toggle', () => {
    render(<NotableChanges {...props} comparing={false} />)
    expect(screen.getByRole('button', { name: /turn comparison on/i })).toBeTruthy()
  })
})
