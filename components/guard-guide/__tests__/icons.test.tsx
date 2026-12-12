import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { SECTIONS } from '@/lib/guard-guide/guard-guide'
import { GUIDE_ICONS, GuideIcon, isGuideIconName } from '../icons'

describe('guide icon map', () => {
  it('has an icon for every section in the guide', () => {
    const missing = SECTIONS.map((s) => s.icon).filter((name) => !isGuideIconName(name))
    expect(missing).toEqual([])
  })

  it('holds exactly the icons the content uses, no spares', () => {
    const used = [...new Set<string>(SECTIONS.map((s) => s.icon))].sort()
    expect(Object.keys(GUIDE_ICONS).sort()).toEqual(used)
  })

  it('renders a decorative svg for a known name and nothing for an unknown one', () => {
    const { container, rerender } = render(<GuideIcon name="Clock" />)
    expect(container.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    rerender(<GuideIcon name="NotAnIcon" />)
    expect(container.querySelector('svg')).toBeNull()
  })
})
