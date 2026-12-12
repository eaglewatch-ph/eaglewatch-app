// Acceptance tests for decision 10 of the SA territory map (PR C): applying a proposal changes who covers a store, and DMC
// scope follows `detachment_supervisors` immediately. In a still-open period the OUTGOING SA loses, and the INCOMING SA gains,
// the store's earlier work dates; closed periods stay closed for non-admins; already-confirmed DTR data is untouched; head-SA
// exceptions continue to apply. Runs the real scope helpers and the real confirmDtrEntry against an in-memory client.
// The apply itself is modelled by `applyMove`, which does what sa_territory_apply does to the data these paths read
// (delete the old SA-position row, insert the new one) and touches nothing else; the SQL side of "dtr_entries unchanged" is
// asserted in supabase/tests/sa_territory_apply.test.sql.
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>
type Db = Record<string, Row[]>

const env = vi.hoisted(() => ({ db: {} as Record<string, Record<string, unknown>[]>, actor: 'u-out', isAdmin: false, headClients: [] as string[] }))

function builder(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  let patch: Row | null = null
  const rows = () => (env.db[table] ?? []).filter((r) => filters.every((f) => f(r)))
  const q: Record<string, unknown> = {}
  q.select = () => q
  q.update = (p: Row) => {
    patch = p
    return q
  }
  q.eq = (c: string, v: unknown) => (filters.push((r) => r[c] === v), q)
  q.is = (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q)
  q.lte = (c: string, v: string) => (filters.push((r) => String(r[c]) <= v), q)
  q.gte = (c: string, v: string) => (filters.push((r) => String(r[c]) >= v), q)
  // `user_id.eq.U,linked_user_ids.cs.{U}`
  q.or = (expr: string) => {
    const id = /user_id\.eq\.([^,]+)/.exec(expr)?.[1]
    filters.push((r) => r.user_id === id || ((r.linked_user_ids as string[] | undefined) ?? []).includes(id as string))
    return q
  }
  q.maybeSingle = () => Promise.resolve({ data: rows()[0] ?? null, error: null })
  q.then = (res: (v: unknown) => unknown) => {
    if (patch) {
      const hit = rows()
      for (const r of hit) Object.assign(r, patch)
      return res({ data: hit.map((r) => ({ id: r.id })), error: null })
    }
    return res({ data: rows(), error: null })
  }
  return q
}
const client = () => ({ from: (t: string) => builder(t) })

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ error: 'rate limited' }) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { dtr: { entry: { confirm: 'c', unconfirm: 'u', edit: 'e', create: 'n', delete: 'd' }, bulk: {} } },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => client(), hasAdminClient: () => true }))
vi.mock('@/lib/sa-scope/head', () => ({
  getHeadClientIds: async () => (env.headClients.length && env.actor === 'u-head' ? env.headClients : []),
  loadHeadDetachmentIds: async () => ['store-1', 'store-2'],
}))
vi.mock('@/lib/dtr-scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/dtr-scope')>()),
  requireSAScope: async () => ({ error: null, supabase: client(), user: { id: env.actor }, isAdmin: env.isAdmin }),
}))

import { getAccessibleDetachmentIds, getSaActionableDetachmentIds, periodLockMessage, periodLockState } from '../dtr-scope'
import { confirmDtrEntry } from '../dtr-actions'

const STORE = 'store-1'
const OTHER = 'store-2'
const CLOSED_MSG = 'Payroll period is closed. Ask an admin to reopen it.'
const OPEN_DATE = '2026-11-03' // an EARLIER work date inside the still-open period
const CLOSED_DATE = '2026-10-05'
const SHOWN = { detachmentId: STORE, storeId: 's1', status: 'present', timeIn: null, timeOut: null, hours: null, editedAt: null, rev: null } // the cell as the confirmer's screen showed it

function seed(): Db {
  return {
    employees: [
      { id: 'e-out', user_id: 'u-out', linked_user_ids: [] },
      { id: 'e-in', user_id: 'u-in', linked_user_ids: [] },
      { id: 'e-head', user_id: 'u-head', linked_user_ids: [] },
    ],
    detachments: [
      { id: STORE, batch_id: 'b1' },
      { id: OTHER, batch_id: 'b1' },
    ],
    payroll_periods: [
      { batch_id: 'b1', start_date: '2026-11-01', end_date: '2026-11-15', status: 'open' },
      { batch_id: 'b1', start_date: '2026-10-01', end_date: '2026-10-31', status: 'closed' },
    ],
    detachment_supervisors: [
      { id: 'ds-1', detachment_id: STORE, employee_id: 'e-out', position: 'Security Assistant', shift: null },
      { id: 'ds-2', detachment_id: OTHER, employee_id: 'e-out', position: 'Security Assistant', shift: null },
      { id: 'ds-3', detachment_id: STORE, employee_id: 'e-dc', position: 'Detachment Commander', shift: null },
    ],
    dtr_entries: [
      { id: 'dtr-open', detachment_id: STORE, store_id: 's1', status: 'present', work_date: OPEN_DATE, confirmed_at: null, confirmed_by: null },
      { id: 'dtr-closed', detachment_id: STORE, store_id: 's1', status: 'present', work_date: CLOSED_DATE, confirmed_at: null, confirmed_by: null },
      { id: 'dtr-filed', detachment_id: STORE, store_id: 's1', status: 'present', work_date: '2026-11-02', confirmed_at: '2026-11-04T01:00:00Z', confirmed_by: 'u-filer' },
    ],
  }
}

/** What sa_territory_apply does to the rows these paths read: swap the store's SA-position row, nothing else. */
function applyMove(storeId: string, toEmployee: string) {
  const ds = env.db.detachment_supervisors
  env.db.detachment_supervisors = ds.filter((r) => !(r.detachment_id === storeId && r.position === 'Security Assistant'))
  env.db.detachment_supervisors.push({ id: 'ds-new', detachment_id: storeId, employee_id: toEmployee, position: 'Security Assistant', shift: null })
}

const snapshot = (t: string) => JSON.stringify(env.db[t])
const as = (actor: string, isAdmin = false) => {
  env.actor = actor
  env.isAdmin = isAdmin
}
const scope = (user: string) => getSaActionableDetachmentIds(client() as never, user, false)
const entry = (id: string) => env.db.dtr_entries.find((r) => r.id === id) as Row

beforeEach(() => {
  env.db = seed() as typeof env.db
  env.actor = 'u-out'
  env.isAdmin = false
  env.headClients = []
})

describe('who is in scope for the store, before and after apply', () => {
  it('before: the outgoing SA covers it and the incoming does not; after: the reverse', async () => {
    expect(await scope('u-out')).toContain(STORE)
    expect(await scope('u-in')).not.toContain(STORE)
    applyMove(STORE, 'e-in')
    expect(await scope('u-out')).not.toContain(STORE)
    expect(await scope('u-in')).toContain(STORE)
  })

  it('stores that did not move keep their SA', async () => {
    applyMove(STORE, 'e-in')
    expect(await scope('u-out')).toEqual([OTHER])
  })

  it('the own-only helper moves the same way (supervisor portal and other own-scope callers)', async () => {
    applyMove(STORE, 'e-in')
    expect(await getAccessibleDetachmentIds(client() as never, 'u-in', false)).toContain(STORE)
    expect(await getAccessibleDetachmentIds(client() as never, 'u-out', false)).not.toContain(STORE)
  })

  it('an admin is unscoped before and after', async () => {
    expect(await getSaActionableDetachmentIds(client() as never, 'u-admin', true)).toBeNull()
    applyMove(STORE, 'e-in')
    expect(await getSaActionableDetachmentIds(client() as never, 'u-admin', true)).toBeNull()
  })

  it('a head SA keeps the whole client before and after (exception unchanged)', async () => {
    env.headClients = ['mcdo']
    as('u-head')
    const before = (await scope('u-head')) ?? []
    applyMove(STORE, 'e-in')
    const after = (await scope('u-head')) ?? []
    expect([...after].sort()).toEqual([...before].sort())
    expect(after).toContain(STORE)
  })
})

describe('confirming an earlier work date in the still-open period', () => {
  it('before apply the outgoing SA can and the incoming SA cannot', async () => {
    as('u-in')
    expect(await confirmDtrEntry('dtr-open', '/p', SHOWN)).toEqual({ error: 'Detachment is outside your scope.' })
    expect(entry('dtr-open').confirmed_at).toBeNull()
    as('u-out')
    expect(await confirmDtrEntry('dtr-open', '/p', SHOWN)).toEqual({ ok: true })
    expect(entry('dtr-open').confirmed_by).toBe('u-out')
  })

  it('after apply the incoming SA can and the outgoing SA cannot', async () => {
    applyMove(STORE, 'e-in')
    as('u-out')
    expect(await confirmDtrEntry('dtr-open', '/p', SHOWN)).toEqual({ error: 'Detachment is outside your scope.' })
    expect(entry('dtr-open').confirmed_at).toBeNull()
    as('u-in')
    expect(await confirmDtrEntry('dtr-open', '/p', SHOWN)).toEqual({ ok: true })
    expect(entry('dtr-open').confirmed_by).toBe('u-in')
  })
})

describe('closed periods stay closed', () => {
  it('neither SA can confirm a closed-period date, before or after apply', async () => {
    for (const phase of ['before', 'after'] as const) {
      if (phase === 'after') applyMove(STORE, 'e-in')
      const holder = phase === 'before' ? 'u-out' : 'u-in'
      as(holder)
      expect(await confirmDtrEntry('dtr-closed', '/p', SHOWN)).toEqual({ error: CLOSED_MSG })
      expect(entry('dtr-closed').confirmed_at).toBeNull()
    }
  })

  it('the period lock state of the store is the same before and after', async () => {
    const read = async () => [await periodLockState(client(), STORE, OPEN_DATE), await periodLockState(client(), STORE, CLOSED_DATE)]
    const before = await read()
    applyMove(STORE, 'e-in')
    expect(await read()).toEqual(before)
    expect(before).toEqual(['open', 'closed'])
    expect(periodLockMessage('closed')).toBe(CLOSED_MSG)
  })

  it('an admin is not period-locked (unchanged by apply)', async () => {
    applyMove(STORE, 'e-in')
    as('u-admin', true)
    expect(await confirmDtrEntry('dtr-closed', '/p', SHOWN)).toEqual({ ok: true })
  })
})

describe('apply leaves DTR data alone', () => {
  it('dtr_entries are identical after the move, including an already-confirmed entry', async () => {
    const before = snapshot('dtr_entries')
    applyMove(STORE, 'e-in')
    expect(snapshot('dtr_entries')).toBe(before)
    expect(entry('dtr-filed')).toMatchObject({ confirmed_at: '2026-11-04T01:00:00Z', confirmed_by: 'u-filer' })
  })

  it('an already-confirmed entry stays confirmed by the original user when the new SA touches it', async () => {
    applyMove(STORE, 'e-in')
    as('u-in')
    expect(await confirmDtrEntry('dtr-filed', '/p', SHOWN)).toEqual({ ok: true })
    expect(entry('dtr-filed').confirmed_by).toBe('u-filer')
  })

  it('other positions on the store (the DC row) are untouched by the move', () => {
    applyMove(STORE, 'e-in')
    expect(env.db.detachment_supervisors.filter((r) => r.detachment_id === STORE).map((r) => r.position).sort()).toEqual([
      'Detachment Commander',
      'Security Assistant',
    ])
  })
})
