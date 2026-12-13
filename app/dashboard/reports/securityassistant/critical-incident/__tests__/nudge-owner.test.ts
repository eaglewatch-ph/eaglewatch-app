// "Nudge owner" on an unresolved critical incident: the gates of nudgeCiOwner, run through the real nudge core against an in-memory
// service-role client. Each case names the production failure it would catch:
//   - non-admin       → an SA / supervisor could email the case owner on an admin's behalf
//   - resolved        → a closed case keeps pinging its owner
//   - cooldown        → one click-happy admin floods the same owner with reminders
//   - owner → filer   → the reminder goes to the wrong person (or to the filer while an owner exists)
//   - nobody to nudge → a "sent" confirmation for a reminder nobody received
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  user: { id: 'admin-1' } as { id: string } | null,
  roles: ['admin'] as string[],
  sectionEdit: { ok: true } as { ok: true } | { ok: false; error: string },
  metaEnabled: true,
  incident: null as Row | null,
  profiles: {} as Record<string, Row>,
  lastNudge: null as Row | null,
  inserts: [] as { table: string; rows: unknown }[],
  adminReads: 0,
}))

vi.mock('@/lib/auth', () => ({
  getAuthUser: async () => h.user,
  getMyActiveRoles: async () => h.roles,
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => h.sectionEdit,
  requireSectionView: async () => ({ ok: true }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'Too many requests.' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(),
  AUDIT_ACTIONS: { critical_incident: { nudge: 'critical_incident.nudge' } },
}))
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMeta: async () => ({ enabled: h.metaEnabled, channels: ['in_app'] }),
}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => ({ mode: 'legacy' }) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: vi.fn() }))
vi.mock('@/lib/notifications/fanout-cap', () => ({ fanoutCapExceeded: () => false, logCappedBlast: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    h.adminReads += 1
    return {
      from: (table: string) => {
        let eqId: string | null = null
        const c: Record<string, unknown> = {}
        for (const m of ['select', 'is', 'order', 'limit']) c[m] = () => c
        c.eq = (_col: string, v: string) => { eqId = v; return c }
        c.maybeSingle = async () => {
          if (table === 'sa_critical_incidents') return { data: h.incident, error: null }
          if (table === 'profiles') return { data: (eqId && h.profiles[eqId]) || null, error: null }
          if (table === 'ci_owner_nudges') return { data: h.lastNudge, error: null }
          return { data: null, error: null }
        }
        c.insert = async (rows: unknown) => { h.inserts.push({ table, rows }); return { error: null } }
        return c
      },
    }
  },
}))

import { nudgeCiOwner } from '../nudge-actions'

const NOW = new Date('2027-01-15T04:00:00.000Z')
const hoursAgo = (n: number) => new Date(NOW.getTime() - n * 3_600_000).toISOString()

function incident(over: Row = {}): Row {
  return {
    id: 'inc-1', incident_ref: 'CI-2027-001', incident_type: 'Theft', risk_category: 'red', status: 'unresolved',
    assigned_to: 'owner-1', submitted_by: 'filer-1', detachments: { name: 'Demo Site' }, ...over,
  }
}
const notificationInserts = () => h.inserts.filter((i) => i.table === 'notifications')
const logInserts = () => h.inserts.filter((i) => i.table === 'ci_owner_nudges')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  h.user = { id: 'admin-1' }
  h.roles = ['admin']
  h.sectionEdit = { ok: true }
  h.metaEnabled = true
  h.incident = incident()
  h.profiles = {
    'admin-1': { id: 'admin-1', full_name: 'Demo Admin', status: 'active' },
    'owner-1': { id: 'owner-1', status: 'active' },
    'filer-1': { id: 'filer-1', status: 'active' },
  }
  h.lastNudge = null
  h.inserts = []
  h.adminReads = 0
})
afterEach(() => { vi.useRealTimers() })

describe('nudgeCiOwner', () => {
  it('refuses a non-admin before touching any data', async () => {
    h.roles = ['sa']
    const res = await nudgeCiOwner('inc-1')
    expect(res).toEqual({ ok: false, error: 'Only an admin can nudge the owner of an incident.' })
    expect(h.adminReads).toBe(0)
    expect(h.inserts).toEqual([])
  })

  it('refuses a resolved incident, with nothing sent or logged', async () => {
    h.incident = incident({ status: 'resolved' })
    const res = await nudgeCiOwner('inc-1')
    expect(res).toEqual({ ok: false, error: 'Only unresolved incidents can be nudged.' })
    expect(h.inserts).toEqual([])
  })

  it('refuses a second nudge inside the 12 h cooldown, and allows one after it', async () => {
    h.lastNudge = { nudged_at: hoursAgo(3) }
    const refused = await nudgeCiOwner('inc-1')
    expect(refused).toEqual({ ok: false, error: 'Already nudged in the last 12h.' })
    expect(h.inserts).toEqual([])

    h.lastNudge = { nudged_at: hoursAgo(13) }
    const allowed = await nudgeCiOwner('inc-1')
    expect(allowed).toEqual({ ok: true, nudgedAt: NOW.toISOString() })
    expect(notificationInserts()).toHaveLength(1)
  })

  it('nudges the owner when there is one, and logs the nudge', async () => {
    const res = await nudgeCiOwner('inc-1')
    expect(res.ok).toBe(true)
    const rows = notificationInserts()[0].rows as Row[]
    expect(rows.map((r) => r.recipient_id)).toEqual(['owner-1'])
    expect(rows[0]).toMatchObject({ kind: 'critical_incident.nudge', payload: { ciId: 'inc-1', actor_full_name: 'Demo Admin' } })
    expect(logInserts()[0].rows).toMatchObject({ critical_incident_id: 'inc-1', nudged_by: 'admin-1', recipient_id: 'owner-1' })
  })

  it('falls back to the filer when nobody owns the incident', async () => {
    h.incident = incident({ assigned_to: null })
    const res = await nudgeCiOwner('inc-1')
    expect(res.ok).toBe(true)
    expect((notificationInserts()[0].rows as Row[]).map((r) => r.recipient_id)).toEqual(['filer-1'])
    expect(logInserts()[0].rows).toMatchObject({ recipient_id: 'filer-1' })
  })

  it('says so when there is nobody active to nudge, and sends nothing', async () => {
    h.incident = incident({ assigned_to: null })
    h.profiles['filer-1'] = { id: 'filer-1', status: 'inactive' }
    const res = await nudgeCiOwner('inc-1')
    expect(res.ok).toBe(false)
    expect(res.ok === false && res.error).toMatch(/nobody to nudge/i)
    expect(h.inserts).toEqual([])
  })

  it('tells the admin to reassign when the owner is no longer active, instead of the generic "nobody" text', async () => {
    h.profiles['owner-1'] = { id: 'owner-1', status: 'inactive' }
    const res = await nudgeCiOwner('inc-1')
    expect(res).toEqual({
      ok: false,
      error: 'The owner of this incident no longer has an active account. Reassign the case, then nudge the new owner.',
    })
    expect(h.inserts).toEqual([])
  })
})
