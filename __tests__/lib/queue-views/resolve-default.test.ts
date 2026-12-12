import { describe, it, expect } from 'vitest'
import { resolveDefaultViewQuery } from '@/lib/queue-views/resolve-default'
import type { SavedView } from '@/lib/queue-views/types'

const v = (id: string, query: string, scope: 'personal' | 'shared', is_team_default = false): SavedView => ({
  id, page_key: 'p', name: id, query, scope, owner_id: 'u', is_team_default,
})

describe('resolveDefaultViewQuery', () => {
  const team = v('t', 'area=NCR', 'shared', true)
  const personal = v('p1', 'q=eton', 'personal')
  const views = [team, personal]

  it('prefers the personal default when it resolves to a visible view', () => {
    expect(resolveDefaultViewQuery({ personalDefaultId: 'p1', views })).toBe('q=eton')
  })
  it('falls back to the team default when no personal default', () => {
    expect(resolveDefaultViewQuery({ personalDefaultId: null, views })).toBe('area=NCR')
  })
  it('falls back to team default when personal pointer is dangling', () => {
    expect(resolveDefaultViewQuery({ personalDefaultId: 'gone', views })).toBe('area=NCR')
  })
  it('returns null when nothing resolves', () => {
    expect(resolveDefaultViewQuery({ personalDefaultId: null, views: [personal] })).toBeNull()
  })
  it('returns null for an empty-query default (no-op view)', () => {
    expect(resolveDefaultViewQuery({ personalDefaultId: 'e', views: [v('e', '', 'personal')] })).toBeNull()
  })
})
