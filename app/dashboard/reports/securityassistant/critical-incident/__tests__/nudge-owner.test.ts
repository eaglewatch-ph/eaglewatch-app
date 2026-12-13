// "Nudge owner" on an unresolved critical incident: the gates of nudgeCiOwner, run through the real nudge core against an in-memory
// service-role client. Each case names the production failure it would catch:
//   - non-admin       → an SA / supervisor could email the case owner on an admin's behalf
//   - resolved        → a closed case keeps pinging its owner
//   - cooldown        → one click-happy admin (or two at once) floods the same owner with reminders; the database step is the authority
//   - owner → filer   → the reminder goes to the wrong person (or to the filer while an owner exists)
//   - audience edited → a registry audience swaps the recipient, so the log names someone who never got the reminder
//   - commit refused  → a "sent" confirmation (or an email) for a reminder that was never committed
//   - nobody to nudge → a "sent" confirmation for a reminder nobody received
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const NOW = new Date('2027-01-15T04:00:00.000Z')

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  user: { id: 'admin-1' } as { id: string } | null,
  roles: ['admin'] as string[],
  sectionEdit: { ok: true } as { ok: true } | { ok: false; error: string },
  metaEnabled: true,
  incident: null as Row | null,
  profiles: {} as Record<string, Row>,
  channels: ['in_app'] as string[],
  dispatch: { mode: 'legacy' } as Row,
  rpcOutcome: 'won' as string,
  rpcError: null as Row | null,
  rpcCalls: [] as { fn: string; args: Row }[],
  adminReads: 0,
  sendEmail: vi.fn(),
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
  getNotificationMeta: async () => ({ enabled: h.metaEnabled, channels: h.channels }),
}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => h.dispatch }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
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
        // The email fan-out reads profiles (email) and preferences by id list; no preference rows = opted in by default.
        c.in = async (_col: string, ids: string[]) => ({
          data: table === 'profiles' ? ids.map((id) => h.profiles[id]).filter(Boolean) : [],
          error: null,
        })
        c.maybeSingle = async () => {
          if (table === 'sa_critical_incidents') return { data: h.incident, error: null }
          if (table === 'profiles') return { data: (eqId && h.profiles[eqId]) || null, error: null }
          return { data: null, error: null }
        }
        return c
      },
      rpc: async (fn: string, args: Row) => {
        h.rpcCalls.push({ fn, args })
        if (h.rpcError) return { data: null, error: h.rpcError }
        return { data: [{ outcome: h.rpcOutcome, nudged_at: NOW.toISOString() }], error: null }
      },
    }
  },
}))

import { nudgeCiOwner } from '../nudge-actions'


function incident(over: Row = {}): Row {
  return {
    id: 'inc-1', incident_ref: 'CI-2027-001', incident_type: 'Theft', risk_category: 'red', status: 'unresolved',
    assigned_to: 'owner-1', submitted_by: 'filer-1', detachments: { name: 'Demo Site' }, ...over,
  }
}
const commits = () => h.rpcCalls.filter((c) => c.fn === 'ci_commit_owner_nudge')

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
    'owner-1': { id: 'owner-1', status: 'active', email: 'owner@eaglewatch.test' },
    'filer-1': { id: 'filer-1', status: 'active' },
  }
  h.channels = ['in_app']
  h.dispatch = { mode: 'legacy' }
  h.rpcOutcome = 'won'
  h.rpcError = null
  h.rpcCalls = []
  h.sendEmail.mockClear()
  h.adminReads = 0
})
afterEach(() => { vi.useRealTimers() })

describe('nudgeCiOwner', () => {
  it('refuses a non-admin before touching any data', async () => {
    h.roles = ['sa']
    const res = await nudgeCiOwner('inc-1')
    expect(res).toEqual({ ok: false, error: 'Only an admin can nudge the owner of an incident.' })
    expect(h.adminReads).toBe(0)
    expect(h.rpcCalls).toEqual([])
  })

  it('refuses a resolved incident, with nothing committed', async () => {
    h.incident = incident({ status: 'resolved' })
    const res = await nudgeCiOwner('inc-1')
    expect(res).toEqual({ ok: false, error: 'Only unresolved incidents can be nudged.' })
    expect(h.rpcCalls).toEqual([])
  })

  it('commits a nudge only through the database step, with the 12 h cooldown, and reports the cooldown refusal', async () => {
    h.rpcOutcome = 'cooldown'
    const refused = await nudgeCiOwner('inc-1')
    expect(refused).toEqual({ ok: false, error: 'Already nudged in the last 12h.' })
    expect(commits()).toHaveLength(1)
    expect(commits()[0].args).toMatchObject({ p_incident_id: 'inc-1', p_cooldown_hours: 12, p_kind: 'critical_incident.nudge' })

    h.rpcOutcome = 'won'
    const allowed = await nudgeCiOwner('inc-1')
    expect(allowed).toEqual({ ok: true, nudgedAt: NOW.toISOString() })
  })

  it('tells the admin to refresh when the case changed or resolved between the read and the commit', async () => {
    h.rpcOutcome = 'changed'
    expect(await nudgeCiOwner('inc-1')).toEqual({ ok: false, error: 'The owner of this incident changed just now. Refresh the page and nudge again.' })
    h.rpcOutcome = 'resolved'
    expect(await nudgeCiOwner('inc-1')).toEqual({ ok: false, error: 'Only unresolved incidents can be nudged.' })
  })

  it('emails the owner exactly once after a committed nudge when the email channel is on', async () => {
    h.channels = ['in_app', 'email']
    const res = await nudgeCiOwner('inc-1')
    expect(res.ok).toBe(true)
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ to: 'owner@eaglewatch.test' })
  })

  it('reports a failed commit and sends no email for it', async () => {
    h.channels = ['in_app', 'email']
    h.rpcError = { message: 'boom' }
    const res = await nudgeCiOwner('inc-1')
    expect(res).toEqual({ ok: false, error: 'Could not send the nudge. Please try again.' })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('nudges the owner when there is one, with the actor and incident in the payload', async () => {
    const res = await nudgeCiOwner('inc-1')
    expect(res.ok).toBe(true)
    expect(commits()).toHaveLength(1)
    expect(commits()[0].args).toMatchObject({
      p_nudged_by: 'admin-1',
      p_recipient_id: 'owner-1',
      p_payload: { ciId: 'inc-1', actor_full_name: 'Demo Admin' },
    })
  })

  it('falls back to the filer when nobody owns the incident', async () => {
    h.incident = incident({ assigned_to: null })
    const res = await nudgeCiOwner('inc-1')
    expect(res.ok).toBe(true)
    expect(commits()[0].args).toMatchObject({ p_recipient_id: 'filer-1' })
  })

  it('targets only the intended owner even when the registry audience resolves to someone else', async () => {
    h.dispatch = { mode: 'registry', recipientIds: ['someone-else', 'another-admin'] }
    const res = await nudgeCiOwner('inc-1')
    expect(res.ok).toBe(true)
    expect(commits()).toHaveLength(1)
    expect(commits()[0].args).toMatchObject({ p_recipient_id: 'owner-1' })
  })

  it('says so when there is nobody active to nudge, and commits nothing', async () => {
    h.incident = incident({ assigned_to: null })
    h.profiles['filer-1'] = { id: 'filer-1', status: 'inactive' }
    const res = await nudgeCiOwner('inc-1')
    expect(res.ok).toBe(false)
    expect(res.ok === false && res.error).toMatch(/nobody to nudge/i)
    expect(h.rpcCalls).toEqual([])
  })

  it('tells the admin to reassign when the owner is no longer active, instead of the generic "nobody" text', async () => {
    h.profiles['owner-1'] = { id: 'owner-1', status: 'inactive' }
    const res = await nudgeCiOwner('inc-1')
    expect(res).toEqual({
      ok: false,
      error: 'The owner of this incident no longer has an active account. Reassign the case, then nudge the new owner.',
    })
    expect(h.rpcCalls).toEqual([])
  })
})
