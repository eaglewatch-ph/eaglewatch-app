import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import GroupChip from '../GroupChip'

describe('GroupChip', () => {
  it('renders the label', () => {
    const { container } = render(<GroupChip label="Group 22 · Iloilo" />)
    expect(container.textContent).toBe('Group 22 · Iloilo')
  })
  it('renders nothing without a label', () => {
    const { container } = render(<GroupChip label={null} />)
    expect(container.textContent).toBe('')
  })
})
