import { describe, it, expect, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { StatusChip, type StatusTone } from '../status-chip'

afterEach(cleanup)

function chip(tone: StatusTone, icon?: 'waiting' | 'attention') {
  const { container } = render(<StatusChip tone={tone} icon={icon}>Word</StatusChip>)
  return container.firstElementChild as HTMLElement
}

describe('StatusChip', () => {
  // A status that differs only by colour fails for colour-blind users and in greyscale prints.
  it('danger and warning always carry their icon', () => {
    const cases: [StatusTone, 'waiting' | 'attention' | undefined, string][] = [
      ['danger', undefined, 'lucide-octagon-alert'],
      ['warning', undefined, 'lucide-clock'],
      ['warning', 'attention', 'lucide-triangle-alert'],
      ['success', undefined, 'lucide-check'],
      ['info', undefined, 'lucide-info'],
    ]
    for (const [tone, icon, cls] of cases) {
      const root = chip(tone, icon)
      const svgs = root.querySelectorAll('svg')
      expect(svgs, `${tone} ${icon ?? ''}`).toHaveLength(1)
      expect(svgs[0].getAttribute('aria-hidden')).toBe('true')
      expect(svgs[0].classList.contains(cls), `${tone} ${icon ?? ''}`).toBe(true)
      cleanup()
    }
    expect(chip('neutral').querySelector('svg')).toBeNull()
  })

  it('uses the tone tokens', () => {
    const danger = chip('danger')
    expect(danger.classList.contains('bg-danger-bg')).toBe(true)
    expect(danger.classList.contains('text-danger-fg')).toBe(true)
    cleanup()
    const neutral = chip('neutral')
    expect(neutral.classList.contains('bg-muted')).toBe(true)
    expect(neutral.classList.contains('text-muted-foreground')).toBe(true)
  })

  it('is not a button', () => {
    const root = chip('info')
    expect(root.tagName).toBe('SPAN')
    expect(root.hasAttribute('role')).toBe(false)
  })
})
