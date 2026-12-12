import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
const h = vi.hoisted(() => ({
  resolve: vi.fn(),
  insert: vi.fn(async (_rows: unknown[]) => ({ error: null as null | { message: string } })),
  notifyAdmins: vi.fn(),
  profiles: [] as Array<{ id: string; status: string; roles: string[]; admin_classifications: string[] }>,
  restrictions: [] as Array<{ classification: string; section_key: string; restricted_action: string }>,
}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: h.resolve }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: h.notifyAdmins }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => table === 'notifications'
      ? { insert: h.insert }
      : table === 'profiles'
        ? { select: () => ({ in: () => ({ order: () => ({ range: async () => ({ data: h.profiles, error: null }) }) }) }) }
        : table === 'admin_section_restrictions'
          ? { select: async () => ({ data: h.restrictions, error: null }) }
          : { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { name: 'Store One' } }) }) }) },
  }),
}))

import { notifyDmcSignedBySa } from '../signed-scan-notify'

const I = { detachmentId: '11111111-1111-4111-8111-111111111111', periodCode: 'P1', periodType: 'payroll', documentId: 'doc-1', replaced: false }

const manhourAdmin = (id: string) => ({ id, status: 'active', roles: ['admin'], admin_classifications: ['manhour'] })

beforeEach(() => { vi.clearAllMocks(); h.profiles = []; h.restrictions = [] })

describe('notifyDmcSignedBySa', () => {
  it('writes one personal notice per resolved Manhour recipient and never touches the shared admin inbox (catches the store and period shown to admins outside Manhour)', async () => {
    h.resolve.mockResolvedValue({ mode: 'registry', recipientIds: ['a', 'b'] })
    h.profiles = [manhourAdmin('a'), manhourAdmin('b')]
    await notifyDmcSignedBySa(I)
    expect(h.insert).toHaveBeenCalledTimes(1)
    const rows = h.insert.mock.calls[0][0] as Array<{ recipient_id: string; kind: string }>
    expect(rows.map((r) => r.recipient_id)).toEqual(['a', 'b'])
    expect(rows.every((r) => r.kind === 'dmc.signed_scan_by_sa')).toBe(true)
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
  it('sends nothing when the kind is switched off or the registry is not routing it (never falls back to all admins)', async () => {
    for (const mode of ['skip', 'legacy']) {
      h.resolve.mockResolvedValue({ mode })
      await notifyDmcSignedBySa(I)
    }
    expect(h.insert).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
  it('skips a Manhour admin whose classification is barred from the DMC section, keeps the others (catches the store and period shown to an admin who cannot open the DMC)', async () => {
    h.resolve.mockResolvedValue({ mode: 'registry', recipientIds: ['barred', 'ok', 'boss'] })
    h.profiles = [
      { id: 'barred', status: 'active', roles: ['admin'], admin_classifications: ['manhour'] },
      { id: 'ok', status: 'active', roles: ['admin'], admin_classifications: ['manhour', 'accounting'] },
      { id: 'boss', status: 'active', roles: ['department_manager'], admin_classifications: ['manhour'] },
    ]
    h.restrictions = [{ classification: 'manhour', section_key: 'manhour-dmc', restricted_action: 'read' }]
    await notifyDmcSignedBySa(I)
    const rows = h.insert.mock.calls[0][0] as Array<{ recipient_id: string }>
    expect(rows.map((r) => r.recipient_id)).toEqual(['ok', 'boss'])
  })
  it('skips an active non-admin who still holds a manhour classification (catches the store and period sent to someone who cannot open the admin DMC page)', async () => {
    h.resolve.mockResolvedValue({ mode: 'registry', recipientIds: ['guard', 'ok'] })
    h.profiles = [
      { id: 'guard', status: 'active', roles: ['guard'], admin_classifications: ['manhour'] },
      manhourAdmin('ok'),
    ]
    await notifyDmcSignedBySa(I)
    const rows = h.insert.mock.calls[0][0] as Array<{ recipient_id: string }>
    expect(rows.map((r) => r.recipient_id)).toEqual(['ok'])
  })
  it('skips an admin barred from the parent Manhour section even when manhour-dmc is open (catches a notice whose link bounces off the Manhour layout)', async () => {
    h.resolve.mockResolvedValue({ mode: 'registry', recipientIds: ['noHub', 'ok'] })
    h.profiles = [
      { id: 'noHub', status: 'active', roles: ['admin'], admin_classifications: ['hr'] },
      manhourAdmin('ok'),
    ]
    h.restrictions = [{ classification: 'hr', section_key: 'manhour', restricted_action: 'read' }]
    await notifyDmcSignedBySa(I)
    const rows = h.insert.mock.calls[0][0] as Array<{ recipient_id: string }>
    expect(rows.map((r) => r.recipient_id)).toEqual(['ok'])
  })
})
