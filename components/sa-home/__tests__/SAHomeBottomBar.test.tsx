import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import SAHomeBottomBar from '../SAHomeBottomBar'

afterEach(() => cleanup())

describe('SAHomeBottomBar', () => {
  it('has the four action slots and no SA Guide slot by default', () => {
    render(<SAHomeBottomBar inspectionHref="/x/inspection" />)
    expect(screen.getAllByRole('link')).toHaveLength(4)
    expect(screen.queryByRole('link', { name: /Guide/ })).toBeNull()
  })

  it('shows a fifth SA Guide slot, last, only with the prop, in the siblings\' slot style', () => {
    render(<SAHomeBottomBar inspectionHref="/x/inspection" showGuide />)
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(5)
    const guide = links[4]
    expect(guide.getAttribute('href')).toBe('/dashboard/reports/guard/guide#for-supervisors')
    expect(guide.textContent).toBe('📖SA Guide')
    // Every slot shares one class string: equal flex-1 share (75px at 375px) and the 44px target floor.
    for (const a of links) {
      expect(a.className).toBe(guide.className)
      expect(a.className).toContain('flex-1')
      expect(a.className).toContain('min-h-[44px]')
    }
  })
})
