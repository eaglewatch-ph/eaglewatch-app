import { describe, expect, it } from 'vitest'
import type { NavIconKey } from '@/lib/nav/admin-nav'
import { navIcon } from '../nav-icons'

describe('navIcon', () => {
  it('falls back to the list icon for an undefined or unknown key', () => {
    const list = navIcon('list')
    expect(navIcon(undefined)).toEqual(list)
    expect(navIcon('no-such-icon' as NavIconKey)).toEqual(list)
  })
  it('returns a different icon for a real key', () => {
    expect(navIcon('dashboard')).not.toEqual(navIcon('list'))
  })
})
