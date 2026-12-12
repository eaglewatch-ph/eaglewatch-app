import { describe, it, expect } from 'vitest'
import { sectionKeyForPath } from '@/lib/admin-rbac/sections'

describe('manhour-dmc section', () => {
  it('routes the DMC subtree to manhour-dmc (longest prefix wins)', () => {
    expect(sectionKeyForPath('/dashboard/admin/manhour/dmc')).toBe('manhour-dmc')
    expect(sectionKeyForPath('/dashboard/admin/manhour/dmc/abc/0127')).toBe('manhour-dmc')
  })
  it('leaves the rest of deployment under deployment', () => {
    expect(sectionKeyForPath('/dashboard/admin/deployment/dar')).toBe('deployment')
  })
})
