import { beforeEach, describe, expect, it, vi } from 'vitest'

// saveAwolSettings reads the current DMC policy first so the audit row can say "from → to". Only the DB client, the gate and the audit log are faked.
const db = vi.hoisted(() => ({
  prev: { data: null as { value: string } | null, error: null as unknown },
  upsert: vi.fn(),
  audit: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: db.audit }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => db.prev }) }),
      upsert: db.upsert,
    }),
  }),
}))

import { saveAwolSettings } from '../actions'

const input = {
  deploymentOfficerName: 'Ofc Synthetic', deploymentOfficerTitle: 'Officer', deploymentManagerName: 'Mgr Synthetic',
  deploymentManagerTitle: 'Manager', hrManagerName: 'Hr Synthetic', hrManagerTitle: 'HR', companyTin: '',
  postOfficeAddressee: 'PO', postageRateCents: 7700, dmcGatePolicy: 'warn_only' as const, batchReminderEnabled: true,
  batchReminderStartDay: 3, returnedAmberDays: 7, returnedRedDays: 14, mailedStaleDays: 30,
}

describe('saveAwolSettings', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // warn_only, not the parser's fallback (strict): an action that dropped the read row would audit the wrong direction.
    db.prev = { data: { value: 'warn_only' }, error: null }
    db.upsert.mockReset().mockResolvedValue({ error: null })
    db.audit.mockReset().mockResolvedValue(undefined)
  })

  it('a failed previous-policy read saves nothing and audits nothing', async () => {
    // Without the early return the unread policy parses as strict: the audit row would record a made-up "strict → warn_only" (or hide a real flip).
    db.prev = { data: null, error: { message: 'boom' } }
    const res = await saveAwolSettings(input)
    expect(res).toEqual({ ok: false, error: expect.stringContaining('nothing was saved') })
    expect(db.upsert).not.toHaveBeenCalled()
    expect(db.audit).not.toHaveBeenCalled()
  })

  it('a healthy read saves and audits the policy flip from the stored value', async () => {
    const res = await saveAwolSettings({ ...input, dmcGatePolicy: 'strict' })
    expect(res).toEqual({ ok: true })
    expect(db.upsert).toHaveBeenCalledTimes(1)
    expect(db.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ dmc_gate_policy: { from: 'warn_only', to: 'strict' } }) }))
  })
})
