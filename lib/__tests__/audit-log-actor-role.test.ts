import { describe, it, expect, vi, beforeEach } from 'vitest'

// logAuditEvent resolves the actor's role from the session profile (auditActorRole): super_admin, then
// department_manager (named even when mergeAdminRoles() has also injected 'admin'), then any other admin-tier
// member as 'admin' — decided by the admin TIER (isAdminRole), not by the 'admin' role bit alone. Every value it
// can return must be allowed by the audit_log.actor_role CHECK, or the insert fails and the row is lost.

const h = vi.hoisted(() => ({
  roles: [] as string[],
  user: { id: 'u1', email: 'u1@example.com' } as { id: string; email: string } | null,
  inserted: [] as Record<string, unknown>[],
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user } }) },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { roles: h.roles, email: 'u1@example.com' } }) }) }),
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => ({ insert: async (row: Record<string, unknown>) => { h.inserted.push(row); return { error: null } } }),
  }),
}))

import fs from 'node:fs'
import path from 'node:path'
import { logAuditEvent, AUDIT_ACTOR_ROLES } from '../audit-log'

async function roleLoggedFor(roles: string[]) {
  h.roles = roles
  h.inserted.length = 0
  await logAuditEvent({ action: 'test.action' })
  expect(h.inserted).toHaveLength(1)
  return h.inserted[0].actor_role
}

beforeEach(() => { h.user = { id: 'u1', email: 'u1@example.com' }; h.inserted.length = 0 })

describe('logAuditEvent actor role (pickRole)', () => {
  it("logs a department_manager-only profile as 'department_manager'", async () => {
    expect(await roleLoggedFor(['department_manager'])).toBe('department_manager')
  })

  it("logs a department_manager who also carries the injected admin bit as 'department_manager'", async () => {
    expect(await roleLoggedFor(['admin', 'department_manager'])).toBe('department_manager')
  })

  it("logs super_admin first even when the profile also carries department_manager", async () => {
    expect(await roleLoggedFor(['department_manager', 'admin', 'super_admin'])).toBe('super_admin')
  })

  it("logs a super_admin-only profile as 'super_admin'", async () => {
    expect(await roleLoggedFor(['super_admin'])).toBe('super_admin')
  })

  it("logs the literal admin role as 'admin'", async () => {
    expect(await roleLoggedFor(['admin'])).toBe('admin')
  })

  it("logs super_admin first even when the profile also carries admin", async () => {
    expect(await roleLoggedFor(['admin', 'super_admin'])).toBe('super_admin')
  })

  it("logs a department_manager who is also an SA as 'department_manager' (the tier outranks the field roles)", async () => {
    expect(await roleLoggedFor(['department_manager', 'sa', 'supervisor'])).toBe('department_manager')
  })

  it.each([
    [['supervisor', 'sa'], 'supervisor'],
    [['sa'], 'sa'],
    [['guard'], 'guard'],
    [[], 'anonymous'],
  ])('logs %j as %s', async (roles, expected) => {
    expect(await roleLoggedFor(roles)).toBe(expected)
  })
})

// The newest migration that (re)defines audit_log_actor_role_check is the list prod enforces once applied.
// A role the code can log but the CHECK refuses is a silently lost audit row, so the two must match exactly.
describe('AUDIT_ACTOR_ROLES matches the audit_log.actor_role CHECK', () => {
  const dir = path.join(process.cwd(), 'supabase/migrations')
  const latest = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .filter((sql) => /ADD CONSTRAINT audit_log_actor_role_check/.test(sql))
    .at(-1)

  it('finds the migration that defines the CHECK', () => {
    expect(latest).toBeDefined()
  })

  it('lists exactly the roles auditActorRole can return', () => {
    const list = latest!.match(/ADD CONSTRAINT audit_log_actor_role_check\s+CHECK \(actor_role IN \(([^)]*)\)\)/)
    expect(list, 'ADD CONSTRAINT … CHECK (actor_role IN (…)) shape').not.toBeNull()
    const sqlRoles = list![1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''))
    expect([...sqlRoles].sort()).toEqual([...AUDIT_ACTOR_ROLES].sort())
  })
})
