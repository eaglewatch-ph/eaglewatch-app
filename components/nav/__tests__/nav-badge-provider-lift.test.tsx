import { describe, expect, it } from 'vitest'
import fs from 'node:fs'

describe('NavBadgeProvider placement', () => {
  it('is created in app/dashboard/layout.tsx around sidebar AND children, and Sidebar no longer creates one', () => {
    const layout = fs.readFileSync('app/dashboard/layout.tsx', 'utf8')
    const sidebar = fs.readFileSync('components/nav/Sidebar.tsx', 'utf8')
    expect(layout).toMatch(/<NavBadgeProvider promise=\{/)
    const open = layout.indexOf('<NavBadgeProvider'), close = layout.indexOf('</NavBadgeProvider>')
    expect(layout.indexOf('<Sidebar')).toBeGreaterThan(open)
    expect(layout.indexOf('{children}')).toBeGreaterThan(open)
    expect(layout.indexOf('{children}')).toBeLessThan(close)
    expect(sidebar).not.toMatch(/loadNavBadges\(/)
    expect(sidebar).not.toMatch(/<NavBadgeProvider/)
  })
})
