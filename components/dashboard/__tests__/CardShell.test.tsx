// components/dashboard/__tests__/CardShell.test.tsx
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { CardShell } from '@/components/dashboard/CardShell'

const base = { cardKey: 'k', title: 'A title', subtitle: 'A subtitle' } as const
const cardRoot = (container: HTMLElement) => container.querySelector('[data-card-key="k"]') as HTMLElement

describe('<CardShell> heroCaption', () => {
  it('renders the caption under the number in a small, non-wrapping element, and the number stays short', () => {
    render(
      <CardShell {...base} heroNum="—" heroCaption="awaiting import">
        <p>body</p>
      </CardShell>,
    )
    const caption = screen.getByText('awaiting import')
    expect(caption.className).toContain('text-xs')
    expect(caption.className).toContain('whitespace-nowrap')
    expect(caption.className).toContain('text-gray-500')
    const num = screen.getByText('—')
    expect(num.className).toContain('text-2xl')
    expect(num.textContent).toBe('—')
    // same right-aligned column, the number first
    expect(num.parentElement).toBe(caption.parentElement)
    expect(num.parentElement!.className).toContain('flex-col')
    expect(num.parentElement!.className).toContain('items-end')
    expect(num.nextElementSibling).toBe(caption)
  })

  it('a "—" hero with a caption does not dim the card as empty', () => {
    const { container } = render(
      <CardShell {...base} heroNum="—" heroCaption="awaiting import">
        <p>body</p>
      </CardShell>,
    )
    expect(cardRoot(container).className).toContain('border-gray-200')
    expect(cardRoot(container).className).not.toContain('bg-gray-50')
    expect(screen.getByRole('heading', { name: 'A title' }).className).toContain('text-gray-900')
  })

  it('without a caption the hero markup is unchanged: the number sits straight in the hero column, no wrapper', () => {
    render(
      <CardShell {...base} heroNum={4}>
        <p>body</p>
      </CardShell>,
    )
    const num = screen.getByText('4')
    expect(num.parentElement!.className).toBe('flex items-center gap-1 shrink-0')
    expect(num.parentElement!.querySelector('.flex-col')).toBeNull()
  })

  it('a 0 hero still dims the card, caption or not', () => {
    const { container } = render(
      <CardShell {...base} heroNum={0}>
        <p>body</p>
      </CardShell>,
    )
    expect(cardRoot(container).className).toContain('bg-gray-50')
  })

  it('a heroSlot wins: the caption is not rendered', () => {
    render(
      <CardShell {...base} heroSlot={<span>live</span>} heroCaption="awaiting import">
        <p>body</p>
      </CardShell>,
    )
    expect(screen.getByText('live')).toBeTruthy()
    expect(screen.queryByText('awaiting import')).toBeNull()
  })
})
