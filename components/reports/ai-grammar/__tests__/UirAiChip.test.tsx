import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import UirAiChip from '../UirAiChip'

describe('UirAiChip', () => {
  it('renders nothing for 0 / negative', () => {
    const { container } = render(<UirAiChip count={0} />)
    expect(container.firstChild).toBeNull()
  })
  it('singular / plural', () => {
    const { rerender } = render(<UirAiChip count={1} />)
    expect(screen.getByText('1 AI suggestion')).toBeTruthy()
    rerender(<UirAiChip count={3} />)
    expect(screen.getByText('3 AI suggestions')).toBeTruthy()
  })
})
