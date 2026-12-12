import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import UirAiFilterChip from '../UirAiFilterChip'

afterEach(cleanup)

describe('UirAiFilterChip', () => {
  // MUTATION: call onToggle(active) instead of onToggle(!active) -> red.
  it('toggling calls onToggle with the opposite of the current state', () => {
    const onToggle = vi.fn()
    const { rerender } = render(<UirAiFilterChip active={false} onToggle={onToggle} />)
    fireEvent.click(screen.getByRole('button', { name: 'AI suggestions' }))
    expect(onToggle).toHaveBeenLastCalledWith(true)
    rerender(<UirAiFilterChip active onToggle={onToggle} />)
    fireEvent.click(screen.getByRole('button', { name: 'AI suggestions' }))
    expect(onToggle).toHaveBeenLastCalledWith(false)
  })
  // MUTATION: hard-code aria-pressed={false} -> red.
  it('aria-pressed mirrors active', () => {
    const { rerender } = render(<UirAiFilterChip active={false} onToggle={() => {}} />)
    expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('false')
    rerender(<UirAiFilterChip active onToggle={() => {}} />)
    expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('true')
  })
  // MUTATION: render a <div role="button" onClick> without key handling -> red.
  it('Enter and Space toggle from the keyboard', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    render(<UirAiFilterChip active={false} onToggle={onToggle} />)
    screen.getByRole('button').focus()
    await user.keyboard('{Enter}')
    await user.keyboard(' ')
    expect(onToggle).toHaveBeenCalledTimes(2)
  })
  it('carries no number (owner Q4)', () => {
    render(<UirAiFilterChip active onToggle={() => {}} />)
    expect(screen.getByRole('button').textContent).toBe('AI suggestions')
  })
})
