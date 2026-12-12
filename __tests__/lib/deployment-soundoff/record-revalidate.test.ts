import { describe, it, expect, vi, beforeEach } from 'vitest'

// Arrival actions render once per click: every UI caller router.refresh()es on
// success, so the actions themselves must not revalidatePath (that makes the
// action's own response carry a second full render). The one exception is a
// single record called with the default — the offline replay, which runs from
// the layout with no router and relies on the revalidate. Each test drives the
// SUCCESS path and asserts it, so a never-reached success can't pass vacuously.

type Call = { table: string; ops: Array<[string, unknown[]]> }
const calls: Call[] = []

function builder(table: string) {
  const c: Call = { table, ops: [] }
  calls.push(c)
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'update', 'insert']) {
    b[m] = (...args: unknown[]) => { c.ops.push([m, args]); return b }
  }
  b.single = async () =>
    insertError
      ? { data: null, error: insertError }
      : { data: { id: `new-${calls.filter(isInsert).length}` }, error: null }
  b.maybeSingle = async () => ({ data: answer(c) })
  return b
}

const has = (c: Call, op: string) => c.ops.some(([n]) => n === op)
const isInsert = (c: Call) => has(c, 'insert')
const isUpdate = (c: Call) => has(c, 'update')
const eqCol = (c: Call, col: string) => c.ops.find(([n, a]) => n === 'eq' && a[0] === col)?.[1][1]

// The row a client_submission_id lookup finds (a replay of a save that landed).
let csidPrior: { id: string } | null = null
// What the csid lookup AFTER a failed insert finds (the insert raced a replay).
let csidAfterInsert: { id: string } | null = null
// Successive answers of the live-arrival lookup (pre-check, then after a 23505).
let liveSeq: unknown[] = []
let insertError: { code: string; message: string } | null = null
const LIVE = { id: 'live-1', sounded_off_at: '2026-06-10T06:00:00Z', recorded_by: 'someone-else', recorded_by_role: 'supervisor' }

function answer(c: Call): unknown {
  if (c.table === 'deployment_soundoffs' && eqCol(c, 'client_submission_id')) {
    return calls.some(isInsert) ? csidAfterInsert : csidPrior
  }
  if (c.table === 'deployment_soundoffs' && eqCol(c, 'movement_id')) return liveSeq.shift() ?? null
  if (c.table === 'guard_movement_reports') {
    return { id: eqCol(c, 'id'), guard_id: 'guard-1', detachment_id: 'det-1', review_status: 'deployed', movement_type: 'assignment_order' }
  }
  if (c.table === 'detachments') return { is_arrival_soundoff_enabled: true, status: 'active' }
  // The void path's row read (by id). By default the record path's live-arrival
  // and client_submission_id lookups find nothing, so every record inserts.
  if (c.table === 'deployment_soundoffs' && eqCol(c, 'id')) {
    return { id: eqCol(c, 'id'), detachment_id: 'det-1', recorded_by: voidRowRecordedBy, voided_at: null }
  }
  return null
}

const revalidatePath = vi.fn()
// Roles of the signed-in caller (default: the injected 'admin' bit) and who recorded the row a void targets.
let sessionRoles: string[] = ['admin']
let voidRowRecordedBy = 'user-1'
// A failed profiles read (null = the read worked).
let profileError: { message: string } | null = null
const getAccessibleDetachmentIds = vi.fn(async (..._a: unknown[]) => [] as string[])
let scopeReadFailed = false
// The employee the signed-in caller is linked to (null = none); 'guard-1' is the guard of every AO the mock serves.
let callerEmployeeId: string | null = null

vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => (profileError ? { data: null, error: profileError } : { data: { status: 'active', roles: sessionRoles } }) }) }),
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (t: string) => builder(t) }) }))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async () => ({ employeeId: callerEmployeeId, readFailed: false }), findEmployeeIdForUser: async () => null }))
vi.mock('@/lib/dtr-scope', () => ({
  getAccessibleDetachmentIds: (...a: unknown[]) => getAccessibleDetachmentIds(...a),
  getAccessibleDetachmentScope: async (...a: unknown[]) => ({ ids: scopeReadFailed ? [] : await getAccessibleDetachmentIds(...a), readFailed: scopeReadFailed }),
}))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({ isArrivalSoundoffEnabledForDetachment: () => true }))
// The Deployment section gate runs for real (requireSectionEdit + canEditSection); only the access snapshot is stubbed.
// 'edit' = classified admin with Deployment edit, 'view' = write-restricted on Deployment, 'readFailed' = the profile read failed.
// 'throws' = the restriction read threw (readRestrictions on a classified admin).
let deploymentAccess: 'edit' | 'view' | 'readFailed' | 'throws' = 'edit'
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: async () => {
    if (deploymentAccess === 'throws') throw new Error('restrictions read failed')
    return {
    userId: 'user-1',
    roles: sessionRoles,
    isAdmin: sessionRoles.some((r) => ['admin', 'super_admin', 'department_manager'].includes(r)),
    isActive: deploymentAccess !== 'readFailed',
    profileReadFailed: deploymentAccess === 'readFailed',
    isSuperAdmin: false,
    isDepartmentManager: false,
    classifications: ['hr'],
    managerClassifications: [],
    restrictions: new Set(deploymentAccess === 'view' ? ['hr:deployment:write'] : []),
    }
  },
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: async () => {},
  AUDIT_ACTIONS: { arrival: { record: 'arrival.record', void: 'arrival.void' } },
}))

import {
  recordDeploymentSoundoff,
  recordDeploymentSoundoffBulk,
  voidDeploymentSoundoff,
  voidDeploymentSoundoffBulk,
} from '@/lib/deployment-soundoff/record'

beforeEach(() => {
  calls.length = 0
  csidPrior = null
  csidAfterInsert = null
  liveSeq = []
  insertError = null
  revalidatePath.mockClear()
  sessionRoles = ['admin']
  profileError = null
  deploymentAccess = 'edit'
  voidRowRecordedBy = 'user-1'
  getAccessibleDetachmentIds.mockClear()
  scopeReadFailed = false
  callerEmployeeId = null
})

describe('recordDeploymentSoundoff', () => {
  it('default (the offline replay — no router) revalidates every page that shows arrivals', async () => {
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ ok: true, data: { id: 'new-1' } })
    expect(calls.filter(isInsert)).toHaveLength(1)
    expect(revalidatePath.mock.calls.map(([p]) => p)).toEqual([
      '/dashboard/admin/deployment/guard-movement',
      '/dashboard/admin/deployment/arrival-soundoffs',
      '/dashboard/supervisors-portal/roster',
      '/dashboard/reports/guard',
    ])
  })

  it('revalidate: false (caller router.refresh()es) records without revalidating', async () => {
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual({ ok: true, data: { id: 'new-1' } })
    expect(calls.filter(isInsert)).toHaveLength(1)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a replay of a save that landed (response lost) revalidates — the replay has no other refresh', async () => {
    csidPrior = { id: 'landed-1' }
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', clientSubmissionId: 'cs-1' }))
      .toEqual({ ok: true, data: { id: 'landed-1' } })
    expect(calls.filter(isInsert)).toHaveLength(0)
    expect(revalidatePath).toHaveBeenCalledTimes(4)
  })

  it('the same idempotent hit with revalidate: false stays quiet', async () => {
    csidPrior = { id: 'landed-1' }
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', clientSubmissionId: 'cs-1', revalidate: false }))
      .toEqual({ ok: true, data: { id: 'landed-1' } })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

// Every success that ends in "already recorded" or a raced insert follows the
// same flag as a fresh insert: the offline replay (default) has no other way to
// show an arrival that landed or that someone else recorded first.
describe('recordDeploymentSoundoff — non-insert successes follow the revalidate flag', () => {
  const DUP = { code: '23505', message: 'duplicate key' }
  const paths: Array<[string, () => void, Record<string, unknown>, unknown]> = [
    [
      'the AO already has a live arrival',
      () => { liveSeq = [LIVE] },
      {},
      { ok: true, data: { id: 'live-1', alreadyRecorded: { soundedOffAt: LIVE.sounded_off_at, recordedBy: 'supervisor' } } },
    ],
    [
      'the insert lost the one-live-arrival race (23505, no csid)',
      () => { liveSeq = [null, LIVE]; insertError = DUP },
      {},
      { ok: true, data: { id: 'live-1', alreadyRecorded: { soundedOffAt: LIVE.sounded_off_at, recordedBy: 'supervisor' } } },
    ],
    [
      'the insert raced its own replay (23505 on client_submission_id)',
      () => { insertError = DUP; csidAfterInsert = { id: 'replayed-1' } },
      { clientSubmissionId: 'cs-1' },
      { ok: true, data: { id: 'replayed-1' } },
    ],
  ]

  for (const [name, arrange, extra, expected] of paths) {
    it(`${name}: default revalidates every arrival page`, async () => {
      arrange()
      expect(await recordDeploymentSoundoff({ movementId: 'ao-1', ...extra })).toEqual(expected)
      expect(revalidatePath).toHaveBeenCalledTimes(4)
    })

    it(`${name}: revalidate: false stays quiet`, async () => {
      arrange()
      expect(await recordDeploymentSoundoff({ movementId: 'ao-1', ...extra, revalidate: false })).toEqual(expected)
      expect(revalidatePath).not.toHaveBeenCalled()
    })
  }
})

describe('bulk + void actions never revalidate (every caller router.refresh()es)', () => {
  it('recordDeploymentSoundoffBulk', async () => {
    expect(await recordDeploymentSoundoffBulk({ movementIds: ['ao-1', 'ao-2'] }))
      .toEqual({ ok: true, recorded: 2, alreadyRecorded: 0, failed: 0, errors: [] })
    expect(calls.filter(isInsert)).toHaveLength(2)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('voidDeploymentSoundoff', async () => {
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' })).toEqual({ ok: true, data: { id: 's1' } })
    expect(calls.filter(isUpdate)).toHaveLength(1)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('voidDeploymentSoundoffBulk', async () => {
    expect(await voidDeploymentSoundoffBulk({ ids: ['s1', 's2'], reason: 'wrong shift' }))
      .toEqual({ ok: true, voided: 2, failed: 0, errors: [] })
    expect(calls.filter(isUpdate)).toHaveLength(2)
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

// The caller's authority is the ADMIN TIER (admin / super_admin / department_manager),
// not the injected 'admin' bit. Every profile below omits 'admin', so a site that
// reverts to roles.includes('admin') changes the outcome and these tests go red.
describe('admin tier — recordDeploymentSoundoff', () => {
  it.each([[['department_manager']], [['super_admin']]])(
    '%j + supervisor is treated as admin: no supervisor-scope lookup, recorded as admin/relayed',
    async (r) => {
      sessionRoles = [...r, 'supervisor']
      expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual({ ok: true, data: { id: 'new-1' } })
      expect(getAccessibleDetachmentIds).not.toHaveBeenCalled()
      const insert = calls.find(isInsert)!.ops.find(([n]) => n === 'insert')![1][0]
      expect(insert).toMatchObject({ recorded_by_role: 'admin' })
    },
  )

  it('a supervisor (not tier) still goes through the scope lookup', async () => {
    sessionRoles = ['supervisor']
    getAccessibleDetachmentIds.mockResolvedValueOnce(['det-1'])
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual({ ok: true, data: { id: 'new-1' } })
    expect(getAccessibleDetachmentIds).toHaveBeenCalledTimes(1)
  })

  it('an unrelated role is refused', async () => {
    sessionRoles = ['sa']
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toHaveProperty('error')
    expect(calls.filter(isInsert)).toHaveLength(0)
  })
})

describe('admin tier — voidDeploymentSoundoff', () => {
  it.each([[['department_manager']], [['super_admin']]])('%j (not the recorder, no supervisor role) may void', async (r) => {
    sessionRoles = r
    voidRowRecordedBy = 'someone-else'
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' })).toEqual({ ok: true, data: { id: 's1' } })
    expect(calls.filter(isUpdate)).toHaveLength(1)
    expect(getAccessibleDetachmentIds).not.toHaveBeenCalled()
  })

  it.each([[['sa']], [['guard']]])('%j (not the recorder) may not void', async (r) => {
    sessionRoles = r
    voidRowRecordedBy = 'someone-else'
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' })).toEqual({ error: 'You are not authorized to void this record.' })
    expect(calls.filter(isUpdate)).toHaveLength(0)
  })
})

// #2888. Failure caught: a supervisor whose detachment-scope read failed was told "not authorized" (a permanent refusal) instead of
// "could not verify" (retry), and a genuinely out-of-scope supervisor must still be refused after a successful read.
describe("supervisor scope — voidDeploymentSoundoff", () => {
  const retry = { error: "Could not verify your access right now. Please try again.", retryAfter: 30 }
  it("a failed scope read gets the retry and nothing is voided", async () => {
    sessionRoles = ["supervisor"]
    voidRowRecordedBy = "someone-else"
    scopeReadFailed = true
    expect(await voidDeploymentSoundoff({ id: "s1", reason: "wrong shift" })).toEqual(retry)
    expect(calls.filter(isUpdate)).toHaveLength(0)
  })
  it("a successful read with the detachment out of scope is still refused; in scope voids", async () => {
    sessionRoles = ["supervisor"]
    voidRowRecordedBy = "someone-else"
    expect(await voidDeploymentSoundoff({ id: "s1", reason: "wrong shift" })).toEqual({ error: "You are not authorized to void this record." })
    expect(calls.filter(isUpdate)).toHaveLength(0)
    getAccessibleDetachmentIds.mockResolvedValueOnce(["det-1"])
    expect(await voidDeploymentSoundoff({ id: "s1", reason: "wrong shift" })).toEqual({ ok: true, data: { id: "s1" } })
  })
})

// #2937. Failure caught: a failed profiles read left roles [] in voidOne, so an admin or in-scope supervisor who is not the recorder was
// told "not authorized" (permanent) instead of "could not verify" (retry), as recordOne already answers.
describe('voidDeploymentSoundoff — profile read failure', () => {
  it('a failed read gets the retry and nothing is voided', async () => {
    sessionRoles = ['super_admin']
    voidRowRecordedBy = 'someone-else'
    profileError = { message: 'db down' }
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' }))
      .toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(calls.filter(isUpdate)).toHaveLength(0)
  })
})

// #3064. Failure caught: an admin made view-only on Deployment (the layout only requires view) could still record or void arrival
// sound-offs, because the admin path checked the admin tier alone. A retryable cause (failed profile read) must stay retryable.
describe('admin Deployment edit gate — record, void and both bulk paths', () => {
  const viewOnly = { error: 'Read-only access for your classification' }
  const retry = { error: 'Could not verify your access right now. Please try again.', retryAfter: 30 }
  beforeEach(() => { sessionRoles = ['admin']; voidRowRecordedBy = 'someone-else' })

  it('ALLOW: an admin who may edit Deployment records and voids (single and bulk)', async () => {
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual({ ok: true, data: { id: 'new-1' } })
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' })).toEqual({ ok: true, data: { id: 's1' } })
    expect(await recordDeploymentSoundoffBulk({ movementIds: ['ao-1', 'ao-2'] })).toMatchObject({ ok: true, recorded: 2, failed: 0 })
    expect(await voidDeploymentSoundoffBulk({ ids: ['s1', 's2'], reason: 'wrong shift' })).toMatchObject({ ok: true, voided: 2, failed: 0 })
  })

  it('DENY: a view-only admin is refused on record and void, and nothing is written', async () => {
    deploymentAccess = 'view'
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual(viewOnly)
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' })).toEqual(viewOnly)
    expect(calls.filter(isInsert)).toHaveLength(0)
    expect(calls.filter(isUpdate)).toHaveLength(0)
  })

  it('DENY: a view-only admin is refused on both bulk paths with one answer, before any row is touched', async () => {
    deploymentAccess = 'view'
    expect(await recordDeploymentSoundoffBulk({ movementIds: ['ao-1', 'ao-2'] })).toEqual(viewOnly)
    expect(await voidDeploymentSoundoffBulk({ ids: ['s1', 's2'], reason: 'wrong shift' })).toEqual(viewOnly)
    expect(calls).toHaveLength(0)
  })

  it('a failed access read stays retryable on record, void and bulk (the offline replay keeps the item)', async () => {
    deploymentAccess = 'readFailed'
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual(retry)
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' })).toEqual(retry)
    expect(await recordDeploymentSoundoffBulk({ movementIds: ['ao-1'] })).toEqual(retry)
    expect(calls.filter(isInsert)).toHaveLength(0)
    // A THROWN restriction read (a classified admin's readRestrictions) is the same retry, not a permanent failure of the replayed item.
    deploymentAccess = 'throws'
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual(retry)
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' })).toEqual(retry)
    expect(await recordDeploymentSoundoffBulk({ movementIds: ['ao-1'] })).toEqual(retry)
    expect(calls.filter(isInsert)).toHaveLength(0)
  })

  it('ALLOW: a view-only admin filing their OWN arrival is still recorded (guard path wins); for someone else it stays refused', async () => {
    deploymentAccess = 'view'
    callerEmployeeId = 'guard-1'
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual({ ok: true, data: { id: 'new-1' } })
    expect(calls.find(isInsert)!.ops.find(([n]) => n === 'insert')![1][0]).toMatchObject({ recorded_by_role: 'guard' })
    callerEmployeeId = 'someone-else'
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual(viewOnly)
  })

  it('ALLOW: a supervisor is unaffected whatever the Deployment classification says (their own scope check authorizes them)', async () => {
    deploymentAccess = 'view'
    sessionRoles = ['supervisor']
    getAccessibleDetachmentIds.mockResolvedValue(['det-1'])
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1', revalidate: false })).toEqual({ ok: true, data: { id: 'new-1' } })
    expect(await voidDeploymentSoundoff({ id: 's1', reason: 'wrong shift' })).toEqual({ ok: true, data: { id: 's1' } })
  })
})
