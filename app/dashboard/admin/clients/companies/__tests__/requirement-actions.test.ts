import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), gate: vi.fn(), audit: vi.fn(), revalidate: vi.fn() }))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.gate }))
vi.mock('@/lib/admin-rbac/access', () => ({ canViewSection: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_: unknown, fn: (user: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
    rpc: mocks.rpc,
  }),
}))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { client: { requirements_update: 'client.requirements.update' } }, logAuditEvent: mocks.audit }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))

import { toRequirementInputs } from '@/lib/client-requirements/parse'
import { toRequirementValues } from '@/lib/client-requirements/resolve'
import { saveClientRequirements } from '../requirements/actions'

const input = {
  clientId: '00000000-0000-4000-8000-000000000001', expectedVersion: 1, follow: true,
  values: toRequirementInputs(toRequirementValues({ final_interview_by: 'Test Interviewer', ojt_days: 3 })),
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.gate.mockResolvedValue({ ok: true, access: {} })
})

describe('saveClientRequirements', () => {
  // Failure caught: a stale save reported as saved, so the second editor believes their values are in.
  it('a version conflict tells the editor to reload and logs nothing', async () => {
    mocks.rpc.mockResolvedValue({ data: { conflict: true }, error: null })
    expect(await saveClientRequirements(input)).toEqual({ error: 'These requirements changed since you opened them. Reload.', conflict: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: an admin with read-only Clients access reaching the write by calling the action directly.
  it('writes nothing for a view-only admin', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await saveClientRequirements(input)).toEqual({ error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Failure caught: a person's name in a requirement ending up in the audit log.
  it('logs field names and followed ids, never values', async () => {
    mocks.rpc.mockResolvedValue({ data: { conflict: false, version: 2, followed_ids: ['d1'], followed: { ojt_days: 1 } }, error: null })
    expect(await saveClientRequirements(input)).toEqual({ ok: true, version: 2, followed: 1 })
    expect(mocks.audit.mock.calls[0][0].metadata).toEqual({ fields: ['ojt_days', 'final_interview_by'], followed_ids: ['d1'], followed: { ojt_days: 1 } })
  })
})
