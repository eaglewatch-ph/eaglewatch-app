// app/dashboard/reports/securityassistant/critical-incident/assign-actions.test.ts
//
// Covers applyAssignment's authorization branch, reached through the two
// exported actions. The DB enforces the same rules independently (RLS + the
// ci_guard_ownership trigger), so this is the app-layer half of a two-layer
// guard — it exists so a refactor cannot silently widen who may assign whom.
//
// Mock shape follows app/dashboard/admin/reports-trash/actions.test.ts, the
// other action file in this repo that mirrors an ownership rule in TS.
import { describe, it, expect, vi, beforeEach } from 'vitest'

// --- Mocks (hoisted above the import of the module under test) ---
const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const rateGate = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const resolveDispatch = vi.hoisted(() => vi.fn())

// The rows the stubbed UPDATE ... RETURNING hands back. A denied UPDATE under
// RLS returns [] with NO error — that is the case `deniedRows` models.
let updateResult: { data: unknown[] | null; error: { message: string } | null } = { data: [], error: null }
let lastUpdatePatch: Record<string, unknown> | null = null
let lastUpdateIds: string[] | null = null
// What the row's tier is BEFORE the action runs — the audit records it as `previous`.
let priorAudience: string | null = null

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: rateGate }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent,
  AUDIT_ACTIONS: {
    critical_incident: {
      assign: 'critical_incident.assign',
      shared: 'critical_incident.shared',
      unshared: 'critical_incident.unshared',
    },
  },
}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => ({ insert: () => ({ error: null }) }) }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      // setIncidentSharedAudience reads the current tier first, so the audit
      // can record what the publish changed FROM:
      //   .select('shared_audience').eq('id', id).is('deleted_at', null).maybeSingle()
      select: () => ({
        eq: () => ({ is: () => ({ maybeSingle: async () => ({ data: { shared_audience: priorAudience }, error: null }) }) }),
      }),
      // .update(patch).in('id', ids).is('deleted_at', null).select(cols)
      update: (patch: Record<string, unknown>) => {
        lastUpdatePatch = patch
        return {
          in: (_col: string, ids: string[]) => {
            lastUpdateIds = ids
            return { is: () => ({ select: () => updateResult }) }
          },
          // setIncidentSharedAudience targets a single row by id, not `.in()`.
          eq: (_col: string, id: string) => {
            lastUpdateIds = [id]
            return { is: () => ({ select: () => updateResult }) }
          },
        }
      },
    }),
  }),
}))

import { assignIncident, bulkAssignIncidents, setIncidentSharedAudience } from './assign-actions'

const ADMIN = 'admin-user-id'
const SA = 'sa-user-id'
const OTHER = 'other-user-id'
const CASE_A = 'case-a'
const CASE_B = 'case-b'

/** One row, shaped like the action's `.select(...)`. */
const row = (id: string) => ({ id, incident_ref: 'INC-1', incident_type: 'Robbery', risk_category: 'red', detachments: { name: 'A Site' } })

function signedInAs(userId: string, isAdmin: boolean) {
  requireSaOrAdmin.mockResolvedValue({ userId, isAdmin, isSa: !isAdmin, roles: isAdmin ? ['admin'] : ['sa'] })
}

beforeEach(() => {
  vi.clearAllMocks()
  lastUpdatePatch = null
  priorAudience = null
  lastUpdateIds = null
  updateResult = { data: [row(CASE_A)], error: null }
  requireSectionEdit.mockResolvedValue({ ok: true, access: {} })
  rateGate.mockResolvedValue({ allowed: true })
  resolveDispatch.mockResolvedValue({ mode: 'skip' })
})

describe('assignIncident / bulkAssignIncidents — authorization', () => {
  it('lets an admin assign a case to somebody else', async () => {
    signedInAs(ADMIN, true)
    const res = await assignIncident(CASE_A, OTHER)
    // `assignedTo` echoes the owner that landed — CriticalIncidentDetail paints the
    // label from it instead of waiting on router.refresh().
    expect(res).toEqual({ ok: true, updated: 1, assignedTo: OTHER })
    expect(lastUpdatePatch).toMatchObject({ assigned_to: OTHER, assigned_by: ADMIN })
  })

  it('lets an admin clear the owner', async () => {
    signedInAs(ADMIN, true)
    const res = await assignIncident(CASE_A, null)
    expect(res).toEqual({ ok: true, updated: 1, assignedTo: null })
    // Clearing the owner must also clear the timestamp, not leave a stale one.
    expect(lastUpdatePatch).toMatchObject({ assigned_to: null, assigned_at: null })
  })

  it('lets a non-admin TAKE a single case for themselves', async () => {
    signedInAs(SA, false)
    const res = await assignIncident(CASE_A, SA)
    expect(res).toEqual({ ok: true, updated: 1, assignedTo: SA })
    expect(lastUpdateIds).toEqual([CASE_A])
  })

  it('refuses a non-admin assigning to someone else, and says so', async () => {
    signedInAs(SA, false)
    const res = await assignIncident(CASE_A, OTHER)
    expect(res).toEqual({ error: 'Only an admin can assign a case to someone else.' })
    expect(lastUpdatePatch).toBeNull() // never reached the database
  })

  it('refuses a non-admin clearing the owner', async () => {
    signedInAs(SA, false)
    const res = await assignIncident(CASE_A, null)
    expect(res).toEqual({ error: 'Only an admin can assign a case to someone else.' })
    expect(lastUpdatePatch).toBeNull()
  })

  // The message must describe what actually happened: a BATCHED self-assignment
  // is refused for being a batch, not for being "to someone else".
  it('refuses a non-admin bulk self-assignment with a message about the batch', async () => {
    signedInAs(SA, false)
    const res = await bulkAssignIncidents([CASE_A, CASE_B], SA)
    expect(res).toEqual({ error: 'Only an admin can assign more than one case at a time.' })
    expect(lastUpdatePatch).toBeNull()
  })

  it('lets an admin bulk-assign', async () => {
    signedInAs(ADMIN, true)
    updateResult = { data: [row(CASE_A), row(CASE_B)], error: null }
    const res = await bulkAssignIncidents([CASE_A, CASE_B], OTHER)
    expect(res).toEqual({ ok: true, updated: 2, assignedTo: OTHER })
  })
})

describe('assignIncident — the RLS zero-row trap', () => {
  // A denied UPDATE matches 0 rows and returns NO error. Reporting that as
  // success would tell the user the owner changed when it did not.
  it('reports a denial when the update matched no rows and returned no error', async () => {
    signedInAs(SA, false)
    updateResult = { data: [], error: null }
    const res = await assignIncident(CASE_A, SA)
    expect(res).toEqual({ error: 'Nothing was assigned — the case may not be visible to you. Refresh and try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('surfaces a real query error', async () => {
    signedInAs(ADMIN, true)
    updateResult = { data: null, error: { message: 'boom' } }
    const res = await assignIncident(CASE_A, OTHER)
    expect(res).toEqual({ error: 'boom' })
  })
})

describe('assignIncident — gates before the write', () => {
  it('stops when the classification gate denies edit', async () => {
    signedInAs(ADMIN, true)
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const res = await assignIncident(CASE_A, OTHER)
    expect(res).toEqual({ error: 'Read-only access for your classification' })
    expect(lastUpdatePatch).toBeNull()
  })

  it('stops when rate limited', async () => {
    signedInAs(ADMIN, true)
    rateGate.mockResolvedValue({ allowed: false })
    const res = await assignIncident(CASE_A, OTHER)
    expect(res).toEqual({ error: 'Too many requests — please wait a moment and try again.' })
    expect(lastUpdatePatch).toBeNull()
  })

  it('caps a bulk assign', async () => {
    signedInAs(ADMIN, true)
    const ids = Array.from({ length: 201 }, (_, i) => `case-${i}`)
    const res = await bulkAssignIncidents(ids, OTHER)
    expect(res).toEqual({ error: 'Assign at most 200 incidents at a time.' })
    expect(lastUpdatePatch).toBeNull()
  })

  it('is a no-op for an empty selection', async () => {
    signedInAs(ADMIN, true)
    const res = await bulkAssignIncidents([], OTHER)
    // An empty selection assigned nobody, so it must not claim an owner either.
    expect(res).toEqual({ ok: true, updated: 0, assignedTo: null })
    expect(lastUpdatePatch).toBeNull()
  })
})

// setIncidentSharedAudience's whole point is that requireSaOrAdmin() ALONE is
// not enough — it passes any SA. This mirrors the same authorization-boundary
// style as the assign tests above, for the same reason (a two-layer guard
// with the DB trigger; a refactor here must not silently widen who can
// publish a case to any staff tier).
describe('setIncidentSharedAudience — authorization', () => {
  it.each([
    ['admins_sa'],
    ['admins_sa_supervisors'],
  ] as const)('lets an admin share a case at the %s tier, sending only shared_audience', async (tier) => {
    signedInAs(ADMIN, true)
    const res = await setIncidentSharedAudience(CASE_A, tier)
    expect(res).toEqual({ ok: true })
    expect(lastUpdatePatch).toEqual({ shared_audience: tier })
    expect(lastUpdateIds).toEqual([CASE_A])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'critical_incident.shared',
      resourceId: CASE_A,
      metadata: { audience: tier, previous: null },
    }))
  })

  it('lets an admin stop sharing (audience null), recording the tier it came from', async () => {
    signedInAs(ADMIN, true)
    priorAudience = 'admins_sa_supervisors'
    const res = await setIncidentSharedAudience(CASE_A, null)
    expect(res).toEqual({ ok: true })
    expect(lastUpdatePatch).toEqual({ shared_audience: null })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'critical_incident.unshared',
      // Without `previous` the audit cannot say what was un-published.
      metadata: { audience: null, previous: 'admins_sa_supervisors' },
    }))
  })

  it('records the prior tier when a case is WIDENED, so an audit can tell a widening from a first publish', async () => {
    signedInAs(ADMIN, true)
    priorAudience = 'admins_sa'
    const res = await setIncidentSharedAudience(CASE_A, 'admins_sa_supervisors')
    expect(res).toEqual({ ok: true })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'critical_incident.shared',
      metadata: { audience: 'admins_sa_supervisors', previous: 'admins_sa' },
    }))
  })

  it('rejects an invalid audience value before ever checking authorization or reaching the database', async () => {
    signedInAs(ADMIN, true)
    const res = await setIncidentSharedAudience(CASE_A, 'everyone' as any)
    expect(res).toEqual({ error: 'Invalid sharing audience.' })
    expect(lastUpdatePatch).toBeNull()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('refuses a non-admin SA even though requireSaOrAdmin lets them through', async () => {
    signedInAs(SA, false)
    const res = await setIncidentSharedAudience(CASE_A, 'admins_sa')
    expect(res).toEqual({ error: 'Only an admin can share a case with staff.' })
    expect(lastUpdatePatch).toBeNull() // never reached the database
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('reports a denial when the update matched no rows and returned no error', async () => {
    signedInAs(ADMIN, true)
    updateResult = { data: [], error: null }
    const res = await setIncidentSharedAudience(CASE_A, 'admins_sa')
    expect(res).toEqual({ error: 'Nothing was shared — the case may not be visible to you.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('surfaces a real query error', async () => {
    signedInAs(ADMIN, true)
    updateResult = { data: null, error: { message: 'boom' } }
    const res = await setIncidentSharedAudience(CASE_A, 'admins_sa')
    expect(res).toEqual({ error: 'boom' })
  })

  it('stops when the classification gate denies edit', async () => {
    signedInAs(ADMIN, true)
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const res = await setIncidentSharedAudience(CASE_A, 'admins_sa')
    expect(res).toEqual({ error: 'Read-only access for your classification' })
    expect(lastUpdatePatch).toBeNull()
  })

  it('stops when rate limited', async () => {
    signedInAs(ADMIN, true)
    rateGate.mockResolvedValue({ allowed: false })
    const res = await setIncidentSharedAudience(CASE_A, 'admins_sa')
    expect(res).toEqual({ error: 'Too many requests — please wait a moment and try again.' })
    expect(lastUpdatePatch).toBeNull()
  })
})
