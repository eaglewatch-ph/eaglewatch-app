// __tests__/components/cards/MobileCard.test.tsx
//
// Minimal render assertions for the MobileCard shell component.
// Covers: compact real card renders slots; skeleton renders; interactive
// card uses role=button; non-interactive card has no role=button.

import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import MobileCard from '@/components/cards/MobileCard'

describe('MobileCard — real card', () => {
  it('renders primary and secondary slots', () => {
    render(
      <MobileCard
        primary={<span>Guard Name</span>}
        secondary={<span>Pending</span>}
      />,
    )
    expect(screen.getByText('Guard Name')).toBeInTheDocument()
    expect(screen.getByText('Pending')).toBeInTheDocument()
  })

  it('renders body and footer slots when provided', () => {
    render(
      <MobileCard
        primary={<span>Primary</span>}
        secondary={<span>Secondary</span>}
        body={<span>Body content</span>}
        footer={<span>Footer content</span>}
      />,
    )
    expect(screen.getByText('Body content')).toBeInTheDocument()
    expect(screen.getByText('Footer content')).toBeInTheDocument()
  })

  it('renders as role=button with correct a11y attrs when onClick provided', () => {
    const onClick = vi.fn()
    render(
      <MobileCard
        primary={<span>Clickable</span>}
        secondary={<span>Status</span>}
        onClick={onClick}
      />,
    )
    const btn = screen.getByRole('button')
    expect(btn).toBeInTheDocument()
    // Fires the click handler
    fireEvent.click(btn)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('does NOT render role=button when no handler is provided', () => {
    render(
      <MobileCard
        primary={<span>Static</span>}
        secondary={<span>Status</span>}
      />,
    )
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('renders role=button with aria-expanded when onToggleExpand provided', () => {
    const onToggleExpand = vi.fn()
    render(
      <MobileCard
        primary={<span>Expandable</span>}
        secondary={<span>Status</span>}
        onToggleExpand={onToggleExpand}
        isExpanded={false}
        rowId="row-1"
      />,
    )
    const btn = screen.getByRole('button')
    expect(btn).toHaveAttribute('aria-expanded', 'false')
  })

  it('renders expanded panel when isExpanded=true and expandedContent provided', () => {
    render(
      <MobileCard
        primary={<span>Expandable</span>}
        secondary={<span>Status</span>}
        onToggleExpand={() => {}}
        isExpanded={true}
        rowId="row-42"
        expandedContent={<div>Expanded details here</div>}
      />,
    )
    expect(screen.getByText('Expanded details here')).toBeInTheDocument()
    const panel = screen.getByRole('region', { name: /row details/i })
    expect(panel).toBeInTheDocument()
  })
})

describe('MobileCard — skeleton', () => {
  it('renders without text content (animate-pulse placeholder)', () => {
    const { container } = render(<MobileCard skeleton />)
    // The skeleton div has animate-pulse class
    expect(container.querySelector('.animate-pulse')).toBeInTheDocument()
    // No real text content rendered
    expect(screen.queryByText(/./)).not.toBeInTheDocument()
  })

  it('uses compact sizing (h-9 avatar, h-10 body placeholder)', () => {
    const { container } = render(<MobileCard skeleton />)
    // Avatar placeholder
    expect(container.querySelector('.h-9.w-9')).toBeInTheDocument()
    // Body placeholder
    expect(container.querySelector('.h-10')).toBeInTheDocument()
  })

  it('uses compact padding p-2.5', () => {
    const { container } = render(<MobileCard skeleton />)
    expect(container.querySelector('.p-2\\.5')).toBeInTheDocument()
  })
})
