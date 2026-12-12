import { describe, it, expect, vi, beforeEach } from 'vitest'

// ---- per-table query-builder mock -----------------------------------------
type Call = { table: string; ops: Array<[string, unknown[]]> }
const calls: Call[] = []
let resolver: (c: Call) => { data?: unknown; error?: unknown }
let insertResult: { data: unknown; error: unknown }

function builder(table: string) {
  const c: Call = { table, ops: [] }
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'update']) {
    b[m] = (...args: unknown[]) => { c.ops.push([m, args]); return b }
  }
  b.insert = (...args: unknown[]) => { c.ops.push(['insert', args]); calls.push(c); return b }
  b.single = async () => (c.ops.some(([n]) => n === 'insert') ? insertResult : resolver(c))
  b.maybeSingle = async () => { calls.push(c); return resolver(c) }
  return b
}

const revalidatePath = vi.fn()
const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
const findEmployeeIdForUser = vi.fn<(...a: unknown[]) => Promise<string | null>>()
const getAccessibleDetachmentIds = vi.fn<(...a: unknown[]) => Promise<string[]>>()
let profileRoles: string[] = []
let profileError: { message: string } | null = null

vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => (profileError ? { data: null, error: profileError } : { data: { status: 'active', roles: profileRoles }, error: null }) }) }),
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (t: string) => builder(t) }) }))
let employeeLink: 'ok' | 'failed' | 'none' = 'ok'
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => (employeeLink === 'ok' ? { employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false } : { employeeId: null, readFailed: employeeLink === 'failed' }), findEmployeeIdForUser: (...a: unknown[]) => findEmployeeIdForUser(...a) }))
let scopeReadFailed = false
vi.mock('@/lib/dtr-scope', () => ({
  getAccessibleDetachmentIds: (...a: unknown[]) => getAccessibleDetachmentIds(...a),
  getAccessibleDetachmentScope: async (...a: unknown[]) => ({ ids: scopeReadFailed ? [] : await getAccessibleDetachmentIds(...a), readFailed: scopeReadFailed }),
}))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({ isArrivalSoundoffEnabledForDetachment: () => true }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) })) // the Deployment-edit gate is covered in record-revalidate.test.ts
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { arrival: { record: 'arrival.record', void: 'arrival.void' } },
}))

import { recordDeploymentSoundoff, recordDeploymentSoundoffBulk } from '@/lib/deployment-soundoff/record'

const AO = { id: 'ao-1', guard_id: 'guard-1', detachment_id: 'det-1', review_status: 'deployed', movement_type: 'assignment_order' }
const LIVE_ROW = { id: 'live-1', sounded_off_at: '2026-09-29T23:42:00.000Z', recorded_by: 'other', recorded_by_role: 'supervisor' }

const hasEq = (c: Call, col: string) => c.ops.some(([n, a]) => n === 'eq' && a[0] === col)
const isLiveLookup = (c: Call) => c.table === 'deployment_soundoffs' && hasEq(c, 'movement_id')
const isCsidLookup = (c: Call) => c.table === 'deployment_soundoffs' && hasEq(c, 'client_submission_id')

let liveRows: Array<unknown | null> // successive answers for the movement_id lookup
let csidRow: unknown | null
let aoRow: unknown

beforeEach(() => {
  calls.length = 0
  vi.clearAllMocks()
  profileRoles = ['admin']
  findEmployeeIdForUser.mockResolvedValue(null)
  getAccessibleDetachmentIds.mockResolvedValue([])
  liveRows = [null]
  csidRow = null
  aoRow = AO
  insertResult = { data: { id: 'new-1' }, error: null }
  resolver = (c) => {
    if (c.table === 'guard_movement_reports') return { data: aoRow }
    if (c.table === 'detachments') return { data: { is_arrival_soundoff_enabled: true, status: 'active' } }
    if (isCsidLookup(c)) return { data: csidRow }
    if (isLiveLookup(c)) return { data: liveRows.length > 1 ? liveRows.shift() : liveRows[0] }
    return { data: null }
  }
})

const inserted = () => calls.filter((c) => c.ops.some(([n]) => n === 'insert'))

describe('recordDeploymentSoundoff — one live arrival per AO', () => {
  it('live arrival exists → ok + alreadyRecorded, no insert, no audit', async () => {
    liveRows = [LIVE_ROW]
    const res = await recordDeploymentSoundoff({ movementId: 'ao-1' })
    expect(res).toEqual({
      ok: true,
      data: { id: 'live-1', alreadyRecorded: { soundedOffAt: LIVE_ROW.sounded_off_at, recordedBy: 'supervisor' } },
    })
    expect(inserted()).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it("labels the row 'you' when the viewer recorded it", async () => {
    liveRows = [{ ...LIVE_ROW, recorded_by: 'user-1' }]
    const res = await recordDeploymentSoundoff({ movementId: 'ao-1' })
    expect(res).toMatchObject({ ok: true, data: { alreadyRecorded: { recordedBy: 'you' } } })
  })

  it('unauthorized caller gets the authorization error, not alreadyRecorded (check is after auth)', async () => {
    profileRoles = []
    liveRows = [LIVE_ROW]
    const res = await recordDeploymentSoundoff({ movementId: 'ao-1' })
    expect(res).toEqual({ error: 'You are not authorized to record this arrival.' })
    expect(calls.some(isLiveLookup)).toBe(false)
  })

  it('no live arrival → inserts and returns plain ok', async () => {
    const res = await recordDeploymentSoundoff({ movementId: 'ao-1' })
    expect(res).toEqual({ ok: true, data: { id: 'new-1' } })
    expect(inserted()).toHaveLength(1)
    expect(revalidatePath).toHaveBeenCalled()
    expect(logAuditEvent).toHaveBeenCalled()
  })

  it('the live lookup filters voided_at IS NULL (a voided arrival frees the AO)', async () => {
    await recordDeploymentSoundoff({ movementId: 'ao-1' })
    const live = calls.find(isLiveLookup)!
    expect(live.ops.some(([n, a]) => n === 'is' && a[0] === 'voided_at' && a[1] === null)).toBe(true)
  })

  it('insert 23505 (no csid) and the re-lookup finds a row → alreadyRecorded (race lost)', async () => {
    liveRows = [null, LIVE_ROW]
    insertResult = { data: null, error: { code: '23505', message: 'duplicate key' } }
    const res = await recordDeploymentSoundoff({ movementId: 'ao-1' })
    expect(res).toMatchObject({ ok: true, data: { id: 'live-1', alreadyRecorded: { recordedBy: 'supervisor' } } })
  })

  it('insert 23505 with nothing to find → surfaces the DB error', async () => {
    liveRows = [null, null]
    insertResult = { data: null, error: { code: '23505', message: 'duplicate key' } }
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ error: 'duplicate key' })
  })

  it('insert 23505 with a clientSubmissionId whose lookup finds the row → plain ok with that id', async () => {
    // first csid lookup (pre-check) misses; the one after the failed insert hits
    let csidCalls = 0
    const base = resolver
    resolver = (c) => (isCsidLookup(c) ? { data: ++csidCalls === 1 ? null : { id: 'replayed-1' } } : base(c))
    insertResult = { data: null, error: { code: '23505', message: 'dup csid' } }
    const res = await recordDeploymentSoundoff({ movementId: 'ao-1', clientSubmissionId: 'cs-1' })
    expect(res).toEqual({ ok: true, data: { id: 'replayed-1' } })
  })

  it('a replay of a known clientSubmissionId short-circuits before the AO checks', async () => {
    csidRow = { id: 'replayed-1' }
    const res = await recordDeploymentSoundoff({ movementId: 'ao-1', clientSubmissionId: 'cs-1' })
    expect(res).toEqual({ ok: true, data: { id: 'replayed-1' } })
    expect(inserted()).toHaveLength(0)
  })
})

describe('recordDeploymentSoundoffBulk — counts', () => {
  it('separates recorded, alreadyRecorded and failed', async () => {
    const base = resolver
    resolver = (c) => {
      if (c.table === 'guard_movement_reports') {
        const id = c.ops.find(([n, a]) => n === 'eq' && a[0] === 'id')![1][1] as string
        if (id === 'ao-bad') return { data: null }
        return { data: { ...AO, id } }
      }
      if (isLiveLookup(c)) {
        const id = c.ops.find(([n, a]) => n === 'eq' && a[0] === 'movement_id')![1][1]
        return { data: id === 'ao-dup' ? LIVE_ROW : null }
      }
      return base(c)
    }
    const res = await recordDeploymentSoundoffBulk({ movementIds: ['ao-new1', 'ao-dup', 'ao-bad', 'ao-new2'] })
    expect(res).toEqual({
      ok: true, recorded: 2, alreadyRecorded: 1, failed: 1, errors: ['Assignment order not found.'],
    })
    expect(inserted()).toHaveLength(2)
  })
})

// #2096: a failed employees read is "could not verify" (retryAfter: the arrival replay handler keeps it queued), never "not authorized".
describe('recordDeploymentSoundoff: employee-link read failure', () => {
  it('a failed read is retryable and inserts nothing', async () => {
    employeeLink = 'failed'; profileRoles = ['guard']
    try {
      expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
      expect(inserted()).toHaveLength(0)
    } finally { employeeLink = 'ok' }
  })
  it('a genuine no-link (not the guard, not a supervisor) keeps the permanent refusal', async () => {
    employeeLink = 'none'; profileRoles = ['guard']
    try { expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ error: 'You are not authorized to record this arrival.' }) } finally { employeeLink = 'ok' }
  })
})

// #2672: a failed read of the supervisor's detachments (ids [] only because nothing was read) is "could not verify", not the permanent
// "not authorized" the offline arrival replay would drop the item for. A successful read of another site still refuses.
describe('recordDeploymentSoundoff: supervisor scope read failure', () => {
  it('a failed scope read is retryable and inserts nothing', async () => {
    profileRoles = ['supervisor']; scopeReadFailed = true
    try {
      expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
      expect(inserted()).toHaveLength(0)
    } finally { scopeReadFailed = false }
  })
  // Failure caught: a supervisor-role user filing their OWN arrival (resolves verified whatever the scope says) was sent to retry
  // because the scope read failed before the role resolver ran.
  it('a supervisor-role guard filing their own arrival is recorded though the scope read fails', async () => {
    profileRoles = ['supervisor']; scopeReadFailed = true
    findEmployeeIdForUser.mockResolvedValue('guard-1')
    try {
      expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ ok: true, data: { id: 'new-1' } })
    } finally { scopeReadFailed = false }
  })
  it('a successful read of the supervisor\'s own site records; of another site keeps the permanent refusal', async () => {
    profileRoles = ['supervisor']
    getAccessibleDetachmentIds.mockResolvedValueOnce(['det-1'])
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ ok: true, data: { id: 'new-1' } })
    getAccessibleDetachmentIds.mockResolvedValueOnce(['det-other'])
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ error: 'You are not authorized to record this arrival.' })
  })
})

// #2196: a failed profiles read (roles unknown) is "could not verify" too, not an empty role set that ends in "not authorized".
describe('recordDeploymentSoundoff: profile read failure', () => {
  it('a failed read is retryable and inserts nothing', async () => {
    profileError = { message: 'db down' }; profileRoles = ['admin']
    try {
      expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
      expect(inserted()).toHaveLength(0)
    } finally { profileError = null }
  })
})
