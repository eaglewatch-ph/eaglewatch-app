import { describe, expect, it, vi, beforeEach } from 'vitest'

// The three guarded UPDATEs (config, quadrant rename, assignment) return { error, stale: true } when
// the row's updated_at moved (PostgREST PGRST116: zero rows matched the token). The clients repaint
// once on the flag, never on the message text. Every other returned error stays unflagged.
const { single } = vi.hoisted(() => ({ single: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { post_inspections: { config_change: 'c', quadrant_change: 'q', assignment_change: 'a' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      q.update = () => q
      q.eq = () => q
      q.select = () => q
      q.single = single
      return q
    },
  }),
}))

import { updateInspectionConfig, renameQuadrant, updateAssignment } from '../actions'

const PGRST116 = { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }
const OTHER = { data: null, error: { code: '23505', message: 'duplicate key value' } }

beforeEach(() => { single.mockReset() })

describe('stale-token conflicts carry stale: true', () => {
  it('updateInspectionConfig', async () => {
    single.mockResolvedValue(PGRST116)
    const res = await updateInspectionConfig('cfg-1', { target_pct: 90 }, '2026-10-01T00:00:00Z')
    expect(res).toEqual({ error: 'Another admin edited this. Refresh and try again.', stale: true })
  })

  it('renameQuadrant', async () => {
    single.mockResolvedValue(PGRST116)
    const res = await renameQuadrant('q-1', 'North', '2026-10-01T00:00:00Z')
    expect(res).toEqual({ error: 'Another admin edited this quadrant. Refresh and try again.', stale: true })
  })

  it('updateAssignment', async () => {
    single.mockResolvedValue(PGRST116)
    const res = await updateAssignment('a-1', { roundsPerShift: 3 }, '2026-10-01T00:00:00Z')
    expect(res).toEqual({ error: 'Another admin edited this assignment. Refresh and try again.', stale: true })
  })
})

describe('other returned errors are not stale', () => {
  it('renameQuadrant duplicate name', async () => {
    single.mockResolvedValue(OTHER)
    const res = await renameQuadrant('q-1', 'North', '2026-10-01T00:00:00Z')
    expect(res).toEqual({ error: 'A quadrant named "North" already exists.' })
    expect('stale' in res).toBe(false)
  })

  it('updateAssignment duplicate shift', async () => {
    single.mockResolvedValue(OTHER)
    const res = await updateAssignment('a-1', { roundsPerShift: 3 }, '2026-10-01T00:00:00Z')
    expect('stale' in res).toBe(false)
  })

  it('updateInspectionConfig generic database error', async () => {
    single.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied' } })
    const res = await updateInspectionConfig('cfg-1', { target_pct: 90 }, '2026-10-01T00:00:00Z')
    expect(res).toEqual({ error: 'permission denied' })
    expect('stale' in res).toBe(false)
  })
})
