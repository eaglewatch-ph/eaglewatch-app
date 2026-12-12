import { describe, expect, it } from 'vitest'
import { NAV_SECTIONS, isGroup } from '@/lib/nav/admin-nav'
import { ADMIN_PAGES } from '../pages'

describe('palette pages carry the sidebar icon', () => {
  it('every page whose link sets an icon carries it', () => {
    const links = NAV_SECTIONS.flatMap((s) => s.entries.flatMap((e) => (isGroup(e) ? e.items : [e])))
    const withIcon = links.filter((l) => l.icon && l.palette !== false)
    expect(withIcon.length).toBeGreaterThan(0)
    for (const l of withIcon) expect(ADMIN_PAGES.find((p) => p.href === l.href)?.icon, l.href).toBe(l.icon)
  })
})
