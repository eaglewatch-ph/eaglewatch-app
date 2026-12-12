// #2900 PR 2 / 3: the session never calls the movement core. A NON-reverting edge goes to gm_review_movement (REVIEW_MOVEMENT_KEYS) and a REVERTING edge of an applied row
// (cancel, withdraw, undo, the record-only answer, the closed request's walk-back, the AO-cancel walk-back) goes to gm_revert_movement (REVERT_MOVEMENT_KEYS). Both payloads are the page's
// facts only; this test drives every branch of transitionMovement and pins each payload to its contract list, both ways. A forged update / audit / employee / linked / actor key fails here.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  reportRows: [] as unknown[],
  dupOf: null as string | null,
  plans: [] as Array<Record<string, any>>,
  rpcNames: [] as string[],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (n: string, a: { p: Record<string, any> }) => {
      m.rpcNames.push(n)
      m.plans.push(a.p)
      return { data: { status: 'committed', linked: null }, error: null, status: 200 }
    },
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'is', 'order', 'limit', 'in', 'not', 'neq', 'or']) b[k] = () => b
      // an awaited LIST read (the revert's audit-history and newer-movement checks, #1752): no rows
      b.then = (res: (v: unknown) => unknown) => res({ data: [], error: null })
      b.maybeSingle = async () =>
        table === 'employees'
          ? { data: { status: 'on_duty', detachment_id: 'd-cur' }, error: null }
          : { data: m.reportRows.shift() ?? null, error: null }
      return b
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => m.dupOf, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: async () => undefined }))
vi.mock('@/lib/movements/notifications', () => ({ fireFilerMovementNotification: async () => undefined, movementNotificationEventForEdge: () => null }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { REVIEW_USE_REVERT_MESSAGE } from '../commit-messages'
import { buildRevertPayload, REVERT_MOVEMENT_KEYS, REVIEW_MOVEMENT_KEYS, transitionMovement } from '../status-transitions'
import type { CommitRpcName, MovementStatus } from '../status-transitions'

const row = (over: Record<string, unknown> = {}) => ({
  guard_id: 'g-1', movement_type: 'on_sick_leave', detachment_id: 'd-1', effective_date: '2026-10-01',
  applied_to_status: true, prior_status: 'on_duty', prior_detachment_id: 'd-0',
  rbtd_leave_type: null, rbtd_is_discipline_case: false, borrowed_to_detachment_id: null, created_at: '2026-10-01T00:00:00.000000+00:00', ...over,
})
const unapplied = (over: Record<string, unknown> = {}) => row({ applied_to_status: false, prior_status: null, ...over })
const linked = { id: 'rbtd-1', guard_id: 'g-1', movement_type: 'request_back_to_duty', rbtd_leave_type: 'on_sick_leave' }

type Branch = {
  name: string
  rows: unknown[]
  from: MovementStatus
  to: MovementStatus
  reason?: string
  resultingMovementId?: string
  dupOf?: string
  /** Which RPC takes the edge: gm_review_movement or gm_revert_movement (both take facts only). */
  rpc: 'review' | 'revert'
}
const BRANCHES: Branch[] = [
  { rpc: 'review', name: 'acknowledge', rows: [row({ applied_to_status: false, prior_status: null })], from: 'pending', to: 'acknowledged' },
  { rpc: 'review', name: 'acknowledge parked as duplicate', rows: [unapplied()], from: 'pending', to: 'acknowledged', dupOf: 'other-mv' },
  { rpc: 'review', name: 'flag with a reason', rows: [unapplied()], from: 'pending', to: 'flagged', reason: 'wrong date' },
  { rpc: 'revert', name: 'cancel', rows: [row()], from: 'acknowledged', to: 'cancelled', reason: 'filed twice' },
  { rpc: 'revert', name: 'withdraw', rows: [row()], from: 'flagged', to: 'withdrawn', reason: 'mistake' },
  { rpc: 'revert', name: 'back to pending', rows: [row()], from: 'acknowledged', to: 'pending' },
  { rpc: 'review', name: 'RBTD approve', rows: [unapplied({ movement_type: 'request_back_to_duty' })], from: 'pending', to: 'approved_back_to_duty', reason: 'ok' },
  { rpc: 'review', name: 'RBTD undo approval', rows: [unapplied({ movement_type: 'request_back_to_duty' })], from: 'approved_back_to_duty', to: 'pending' },
  { rpc: 'review', name: 'RBTD back_to_duty (the order closes it: resulting_movement_id travels)', rows: [unapplied({ movement_type: 'request_back_to_duty' })], from: 'approved_back_to_duty', to: 'back_to_duty', resultingMovementId: 'ao-9' },
  { rpc: 'revert', name: 'RBTD reversal (direct)', rows: [row({ movement_type: 'request_back_to_duty' })], from: 'back_to_duty', to: 'approved_back_to_duty' },
  { rpc: 'revert', name: 'AO cancel + linked RBTD walk-back (derived in the database)', rows: [row({ movement_type: 'assignment_order' }), linked], from: 'acknowledged', to: 'cancelled' },
]

// The contract list of gm_review_movement (pr2-contract.md / plan 3.1 "Input allowlists"), written out a second time on purpose: the constant the
// funnel imports must equal it, so a key added to one side only fails here.
const REVIEW_CONTRACT_KEYS = [
  'id', 'from', 'to_status', 'expected_status', 'expected_detachment_id', 'expected_movement_type', 'expected_movement_guard_id',
  'expected_movement_detachment_id', 'expected_movement_borrowed_to_detachment_id', 'expected_movement_effective_date', 'unassign_if_store_closed', 'licence_override_reason', 'reason', 'reviewer_notes', 'duplicate_of', 'resulting_movement_id',
]
const reviewAllowed = new Set<string>(REVIEW_CONTRACT_KEYS)
const reviewUsed = new Set<string>()
// The contract list of gm_revert_movement (plan 3.1 "Input allowlists"), written out a second time on purpose, as above.
const REVERT_CONTRACT_KEYS = ['id', 'from', 'to_status', 'expected_movement', 'record_only', 'expected_status', 'expected_detachment_id', 'unassign_if_store_closed', 'licence_override_reason', 'reason']
const EXPECTED_MOVEMENT_KEYS = ['movement_type', 'detachment_id', 'borrowed_to_detachment_id', 'guard_id', 'applied_seq']
const revertAllowed = new Set<string>(REVERT_CONTRACT_KEYS)
// Keys of the legacy plan: the review payload must carry none of them (the database derives every one).
const FORGEABLE_PLAN_KEYS = ['update', 'audit', 'employee', 'linked', 'actor_id', 'actor_role']

beforeEach(() => {
  m.reportRows.length = 0
  m.plans.length = 0
  m.rpcNames.length = 0
  m.dupOf = null
})

describe('every transitionMovement branch sends only allowlisted columns', () => {
  it.each(BRANCHES)('$name', async (b) => {
    m.reportRows.push(...b.rows)
    m.dupOf = b.dupOf ?? null
    const r = await transitionMovement({
      movementId: 'mv-1', fromStatus: b.from, toStatus: b.to, actorId: 'u-1', actorRole: 'admin', reason: b.reason,
      resultingMovementId: b.resultingMovementId, revalidate: false,
    })
    expect(r.ok).toBe(true)
    expect(m.plans).toHaveLength(1)
    // Catches a forward edge sent to the revert entry (or a revert stranded on the review entry, which answers use_revert) and any call of the movement core.
    expect(m.rpcNames, b.name).toEqual([b.rpc === 'review' ? 'gm_review_movement' : 'gm_revert_movement'])
    const sent = Object.keys(m.plans[0])
    const contract = b.rpc === 'review' ? reviewAllowed : revertAllowed
    for (const k of sent) {
      expect(contract.has(k), `${b.rpc} payload key ${k} is not in the contract allowlist`).toBe(true)
      expect(m.plans[0][k], `${k} must be omitted, not sent as undefined`).not.toBeUndefined()
      if (b.rpc === 'review') reviewUsed.add(k)
    }
    for (const k of FORGEABLE_PLAN_KEYS) expect(sent, `forwarded caller-built ${k}`).not.toContain(k)
    if (b.rpc === 'revert') expect(Object.keys(m.plans[0].expected_movement).sort()).toEqual([...EXPECTED_MOVEMENT_KEYS].sort())
  })
})

/**
 * The v_allowed list of the newest migration that restates fn's whole body. A NEWER migration that edits fn in place (an anchored
 * replace() inside a DO block) carries no v_allowed declaration to read; if it so much as names v_allowed, it may have changed the list,
 * so this throws rather than pin a stale one.
 */
function migrationAllowedKeys(fn: string): string[] {
  const dir = join(__dirname, '../../../supabase/migrations')
  const decl = /v_allowed constant text\[\] := ARRAY\[([^\]]*)\]/
  const restates = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\b`)
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({ f, sql: readFileSync(join(dir, f), 'utf8') }))
    .filter((x) => restates.test(x.sql))
  const full = files.filter((x) => decl.test(x.sql)).pop()
  if (!full) return []
  const laterEditsOfList = files.filter((x) => x.f > full.f && /v_allowed/.test(x.sql)).map((x) => x.f)
  if (laterEditsOfList.length) throw new Error(`${fn}: ${laterEditsOfList.join(', ')} edits v_allowed in place; restate the list there`)
  const list = decl.exec(full.sql)?.[1] ?? ''
  return [...list.matchAll(/'([a-z_]+)'/g)].map((x) => x[1])
}

describe('the gm_review_movement payload is pinned to the contract allowlist, both ways', () => {
  it('CommitRpcName is exactly the three RPC names the status-write inventory knows (the core is never one of them)', () => {
    // A Record over the union: adding or dropping a name fails typecheck until this list (and the inventory) follows.
    const names: Record<CommitRpcName, true> = { gm_cancel_loan_safely: true, gm_revert_movement: true, gm_review_movement: true }
    expect(Object.keys(names).sort()).toEqual(['gm_cancel_loan_safely', 'gm_revert_movement', 'gm_review_movement'])
  })

  it('REVIEW_MOVEMENT_KEYS equals the contract list', () => {
    expect([...REVIEW_MOVEMENT_KEYS].sort()).toEqual([...REVIEW_CONTRACT_KEYS].sort())
  })

  // Catches the app sending a key the function refuses (22023 on every review) or the function dropping one the app still sends.
  it('REVERT_MOVEMENT_KEYS equals the contract list', () => {
    expect([...REVERT_MOVEMENT_KEYS].sort()).toEqual([...REVERT_CONTRACT_KEYS].sort())
  })

  // Catches the app sending a key gm_revert_movement refuses (22023 on every revert) or the function dropping one the app still sends.
  it('REVERT_MOVEMENT_KEYS equals v_allowed in the gm_revert_movement migration', () => {
    const sqlKeys = migrationAllowedKeys('gm_revert_movement')
    expect(sqlKeys.length).toBeGreaterThan(0)
    expect([...REVERT_MOVEMENT_KEYS].sort()).toEqual(sqlKeys.sort())
  })

  // Catches a caller-built audit / update / employee / actor key riding on a revert payload (the #3148 forging path): the builder emits none, whatever the plan held.
  it('buildRevertPayload carries only the page\'s facts, even when handed a plan with a status patch', () => {
    const p = buildRevertPayload({
      movementId: 'mv-1', fromStatus: 'acknowledged', toStatus: 'cancelled', reason: 'r',
      employee: { id: 'g-1', status: 'on_duty', detachment_id: 'd-0', expected_status: 'on_sick_leave', unassign_if_store_closed: true, licence_override_reason: 'why' },
      row: { movement_type: 'on_sick_leave', guard_id: 'g-1', detachment_id: 'd-1', borrowed_to_detachment_id: null, applied_seq: 7 },
    })
    expect(Object.keys(p).sort()).toEqual(['expected_movement', 'from', 'id', 'licence_override_reason', 'reason', 'to_status', 'unassign_if_store_closed'])
    expect(p).not.toHaveProperty('record_only')
    expect(p.expected_movement).toEqual({ movement_type: 'on_sick_leave', detachment_id: 'd-1', borrowed_to_detachment_id: null, guard_id: 'g-1', applied_seq: 7 })
  })

  // Catches the record-only answer losing its compare state (the guard is then reverted blind) or carrying a status / store to write.
  it('buildRevertPayload turns a compare-only employee object into record_only with the shown state and nothing to write', () => {
    const p = buildRevertPayload({
      movementId: 'mv-1', fromStatus: 'acknowledged', toStatus: 'cancelled', reason: 'Record only: x',
      employee: { id: 'g-1', expected_status: 'on_duty', expected_detachment_id: null },
      row: { movement_type: 'on_sick_leave', guard_id: 'g-1', detachment_id: 'd-1', borrowed_to_detachment_id: null, applied_seq: null },
    })
    expect(p).toMatchObject({ record_only: true, expected_status: 'on_duty', expected_detachment_id: null })
    expect(p).not.toHaveProperty('status')
    expect(p).not.toHaveProperty('employee')
  })

  it('REVIEW_MOVEMENT_KEYS equals v_allowed in the gm_review_movement migration', () => {
    // The newest migration that restates the whole body holds the list (20270126120100 added duplicate_of); a later in-place edit
    // (20270214100000) must leave v_allowed alone, or migrationAllowedKeys fails it.
    const sqlKeys = migrationAllowedKeys('gm_review_movement')
    expect(sqlKeys.length).toBeGreaterThan(0)
    expect([...REVIEW_MOVEMENT_KEYS].sort()).toEqual(sqlKeys.sort())
  })

  it('every branch together sends every contract key but unassign_if_store_closed (a revert key the forward route never carries)', () => {
    expect(reviewUsed.has('licence_override_reason')).toBe(false) // exercised by the dedicated case below
    const missing = REVIEW_CONTRACT_KEYS.filter((k) => !reviewUsed.has(k) && k !== 'unassign_if_store_closed' && k !== 'licence_override_reason')
    expect(missing).toEqual([])
  })

  it('a licence override reason travels as licence_override_reason, and nothing else about the guard does', async () => {
    m.reportRows.push(row({ movement_type: 'assignment_order', applied_to_status: false, prior_status: null }))
    await transitionMovement({ movementId: 'mv-1', fromStatus: 'pending', toStatus: 'acknowledged', actorId: 'u-1', actorRole: 'admin', revalidate: false, licenceOverrideReason: '  renewal filed  ' })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).toEqual({
      id: 'mv-1', from: 'pending', to_status: 'acknowledged', expected_status: 'on_duty', expected_detachment_id: 'd-cur', licence_override_reason: 'renewal filed',
      expected_movement_type: 'assignment_order', expected_movement_guard_id: 'g-1', expected_movement_detachment_id: 'd-1', expected_movement_borrowed_to_detachment_id: null, expected_movement_effective_date: '2026-10-01',
    })
  })

  // Catches the duplicate park staying on gm_commit_transition (where the caller builds the facts and the database cannot re-check the twin), or
  // the park naming the wrong state: it is pending -> needs_review naming the twin, with the auto-flag note, and no guard compare keys.
  it('a duplicate park goes to gm_review_movement as pending -> needs_review with duplicate_of and reviewer_notes', async () => {
    m.reportRows.push(unapplied({ movement_type: 'assignment_order' }))
    m.dupOf = 'other-mv'
    await transitionMovement({ movementId: 'mv-1', fromStatus: 'pending', toStatus: 'acknowledged', actorId: 'u-1', actorRole: 'admin', revalidate: false })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).toEqual({
      id: 'mv-1', from: 'pending', to_status: 'needs_review', duplicate_of: 'other-mv', reviewer_notes: 'dup',
      expected_movement_type: 'assignment_order', expected_movement_guard_id: 'g-1', expected_movement_detachment_id: 'd-1', expected_movement_borrowed_to_detachment_id: null, expected_movement_effective_date: '2026-10-01',
    })
  })

  // Catches the RBTD close losing its order link (the database then refuses bad_link) or carrying a caller-built update: the payload is the page's facts plus resulting_movement_id only.
  it('closing an RBTD with an order goes to gm_review_movement with resulting_movement_id and no caller-built update', async () => {
    m.reportRows.push(unapplied({ movement_type: 'request_back_to_duty' }))
    await transitionMovement({ movementId: 'rbtd-1', fromStatus: 'approved_back_to_duty', toStatus: 'back_to_duty', actorId: 'u-1', actorRole: 'admin', resultingMovementId: 'ao-9', revalidate: false })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).toMatchObject({ id: 'rbtd-1', from: 'approved_back_to_duty', to_status: 'back_to_duty', resulting_movement_id: 'ao-9' })
    for (const k of FORGEABLE_PLAN_KEYS) expect(m.plans[0]).not.toHaveProperty(k)
  })
  it('closing an RBTD without an order sends no resulting_movement_id (the database answers bad_link)', async () => {
    m.reportRows.push(unapplied({ movement_type: 'request_back_to_duty' }))
    await transitionMovement({ movementId: 'rbtd-1', fromStatus: 'approved_back_to_duty', toStatus: 'back_to_duty', actorId: 'u-1', actorRole: 'admin', revalidate: false })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).not.toHaveProperty('resulting_movement_id')
  })

  // Catches PR 2 stranding reverts: an applied row cancelled / withdrawn / sent back to pending must reach gm_revert_movement, because gm_review_movement answers it with use_revert.
  it.each([
    ['acknowledged', 'cancelled'], ['acknowledged', 'pending'], ['flagged', 'pending'], ['flagged', 'cancelled'], ['flagged', 'withdrawn'],
  ] as const)('an applied row %s -> %s goes to gm_revert_movement, never gm_review_movement', async (from, to) => {
    m.reportRows.push(row())
    await transitionMovement({ movementId: 'mv-1', fromStatus: from, toStatus: to, actorId: 'u-1', actorRole: 'admin', reason: 'x', revalidate: false })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
  })

  // R1-B1: catches the page reading a report, someone retyping or re-destinating it, and the approval then running for the new type / store (the database
  // compares these facts under its lock and answers the plain conflict).
  it('every review payload names the movement facts the page read (type, guard, store, borrowed-to store)', async () => {
    m.reportRows.push(unapplied({ movement_type: 'on_duty_borrowed', detachment_id: null, borrowed_to_detachment_id: 'd-2' }))
    await transitionMovement({ movementId: 'mv-1', fromStatus: 'pending', toStatus: 'borrowed', actorId: 'u-1', actorRole: 'admin', revalidate: false })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).toMatchObject({
      expected_movement_type: 'on_duty_borrowed', expected_movement_guard_id: 'g-1', expected_movement_detachment_id: null, expected_movement_borrowed_to_detachment_id: 'd-2', expected_movement_effective_date: '2026-10-01',
    })
  })

  // R1-F1 / R1-B9: catches an applied row sent through the forward entry on an edge it answers with use_revert (the park, an approval, an undo of an approval,
  // a cancel): the old RPC keeps them (the table's snapshot guard refuses the unsafe ones). The lateral flag edges are the only applied-row edges that go to it.
  it.each<[MovementStatus, MovementStatus, string | undefined]>([
    ['pending', 'needs_review', 'other-mv'], ['flagged', 'approved_back_to_duty', undefined], ['approved_back_to_duty', 'pending', undefined], ['approved_back_to_duty', 'cancelled', undefined],
  ])('an APPLIED row %s -> %s never goes to gm_review_movement', async (from, to, dupOf) => {
    m.reportRows.push(row({ movement_type: 'request_back_to_duty' }))
    m.dupOf = dupOf ?? null
    await transitionMovement({ movementId: 'mv-1', fromStatus: from, toStatus: dupOf ? 'acknowledged' : to, actorId: 'u-1', actorRole: 'admin', reason: 'x', revalidate: false })
    expect(m.rpcNames.filter((n) => n === 'gm_review_movement')).toEqual([])
  })
  // R2-B1: catches cancelling an APPLIED approved request committing as `cancelled` while the guard stays in the applied state (that edge has no revert patch,
  // so the table's snapshot guard sees no change): the funnel answers with the use_revert sentence and writes nothing.
  it('an APPLIED approved request cancelled is refused with the use_revert sentence and no RPC runs', async () => {
    m.reportRows.push(row({ movement_type: 'request_back_to_duty' }))
    const r = await transitionMovement({ movementId: 'mv-1', fromStatus: 'approved_back_to_duty', toStatus: 'cancelled', actorId: 'u-1', actorRole: 'admin', reason: 'filed in error', revalidate: false })
    expect(r).toEqual({ ok: false, error: REVIEW_USE_REVERT_MESSAGE })
    expect(m.rpcNames).toEqual([])
  })
  it.each([['acknowledged', 'flagged'], ['flagged', 'acknowledged']] as const)('an applied row %s -> %s (lateral) goes to gm_review_movement', async (from, to) => {
    m.reportRows.push(row())
    await transitionMovement({ movementId: 'mv-1', fromStatus: from, toStatus: to, actorId: 'u-1', actorRole: 'admin', reason: 'x', revalidate: false })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
  })

  // The same edge on a legacy flagged row that never applied has nothing to revert: the review entry accepts it.
  it('a legacy unapplied flagged -> pending goes to gm_review_movement', async () => {
    m.reportRows.push(row({ applied_to_status: false, prior_status: null }))
    await transitionMovement({ movementId: 'mv-1', fromStatus: 'flagged', toStatus: 'pending', actorId: 'u-1', actorRole: 'admin', revalidate: false })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
  })
})

// The closed-store confirm travels as the top-level key unassign_if_store_closed on a revert (inside the contract list above); an apply never sends it.
describe('the closed-store confirm key', () => {
  const cases: Array<{ name: string; rows: unknown[]; from: MovementStatus; to: MovementStatus; confirm?: boolean }> = [
    { name: 'apply (acknowledge)', rows: [row({ movement_type: 'assignment_order', applied_to_status: false, prior_status: null })], from: 'pending', to: 'acknowledged' },
    { name: 'plain revert', rows: [row({ movement_type: 'assignment_order' })], from: 'acknowledged', to: 'cancelled' },
    { name: 'confirmed revert', rows: [row({ movement_type: 'assignment_order' })], from: 'acknowledged', to: 'cancelled', confirm: true },
    { name: 'apply with a confirm asked for (must not send the flag)', rows: [row({ movement_type: 'assignment_order', applied_to_status: false, prior_status: null })], from: 'pending', to: 'acknowledged', confirm: true },
  ]
  // Catches a confirm key riding on an apply (a revert-only key) or a revert losing it, and any caller-built employee object on either route.
  it.each(cases)('$name', async (c) => {
    m.reportRows.push(...c.rows)
    await transitionMovement({ movementId: 'mv-1', fromStatus: c.from, toStatus: c.to, actorId: 'u-1', actorRole: 'admin', revalidate: false, confirmClosedStore: c.confirm })
    expect(m.plans[0]).not.toHaveProperty('employee')
    expect('unassign_if_store_closed' in m.plans[0]).toBe(c.name === 'confirmed revert')
  })
})

// Inventory (#2900 PR 3): file B revokes EXECUTE on the movement core and the old revert entry points from every session role, so a call of one of
// those names from app code would answer 42501 in production while every mocked unit test stays green. Catches a revoked name called after file B.
describe('no app source calls a revoked movement RPC', () => {
  const REVOKED = ['gm_commit_transition', 'gm_apply_update', 'gm_commit_revert_checked', 'bulk_undo_guard_movement']
  const root = join(__dirname, '../../..')
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) return []
      const p = join(dir, e.name)
      if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(p)
      return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : []
    })
  it('app/, lib/ and components/ name none of them as a string (an rpc name)', () => {
    const hits: string[] = []
    for (const d of ['app', 'lib', 'components']) {
      for (const f of walk(join(root, d))) {
        const src = readFileSync(f, 'utf8')
        for (const n of REVOKED) if (new RegExp(`\\.rpc\\(\\s*['"\`]${n}['"\`]`).test(src)) hits.push(`${f.slice(root.length + 1)}: ${n}`)
      }
    }
    expect(hits).toEqual([])
  })
})
