import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import UirAiNudgeDialog, { type UirAiNudge } from '../UirAiNudgeDialog'

const nudge = (over: Partial<UirAiNudge> = {}): UirAiNudge => ({ title: 'Approve this UIR?', body: "2 AI grammar suggestions on this UIR haven't been reviewed — continue anyway?", continueLabel: 'Approve anyway', onContinue: vi.fn(), ...over })

describe('UirAiNudgeDialog', () => {
  it('closed when there is no nudge', () => {
    render(<UirAiNudgeDialog nudge={null} onClose={vi.fn()} />)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
  it('Continue runs the action once and closes', () => {
    const n = nudge(); const onClose = vi.fn()
    render(<UirAiNudgeDialog nudge={n} onClose={onClose} />)
    expect(screen.getByRole('alertdialog')).toHaveTextContent("2 AI grammar suggestions on this UIR haven't been reviewed")
    fireEvent.click(screen.getByRole('button', { name: 'Approve anyway' }))
    expect(n.onContinue).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('Cancel runs nothing', () => {
    const n = nudge(); const onClose = vi.fn()
    render(<UirAiNudgeDialog nudge={n} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(n.onContinue).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })
  it('Review suggestions only exists when the host gives onReview, and runs ONLY it', () => {
    const onReview = vi.fn(); const n = nudge({ onReview })
    const { rerender } = render(<UirAiNudgeDialog nudge={n} onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Review suggestions' }))
    expect(onReview).toHaveBeenCalledTimes(1)
    expect(n.onContinue).not.toHaveBeenCalled()
    rerender(<UirAiNudgeDialog nudge={nudge()} onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Review suggestions' })).toBeNull()
  })
})
