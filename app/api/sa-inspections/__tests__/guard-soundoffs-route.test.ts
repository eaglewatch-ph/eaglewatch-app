// GET /api/sa-inspections/guard-soundoffs returns one guard's 30-day sound-off history. Failures caught: a caller who may
// not see it (plain guard, admin without the SA reports section, nobody signed in) getting rows or triggering a read, a
// malformed id reaching the database, the query losing its guard / window filter, and a database message reaching the browser.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const createClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))

import { GET, dynamic } from '../guard-soundoffs/route'

const GUARD = '11111111-1111-4111-8111-111111111111'
const ROWS = [{ incident_date: '2026-11-03', incident_type: 'missing_end' }]

let queries: unknown[][]
let result: { data: unknown; error: unknown }

// The client itself must not be thenable (awaiting createClient() would unwrap it); only its query builder is.
function client() {
  const builder: Record<string, unknown> = { then: (resolve: (v: unknown) => void) => resolve(result) }
  for (const method of ['select', 'eq', 'in', 'gte', 'order']) {
    builder[method] = (...args: unknown[]) => { queries.push([method, ...args]); return builder }
  }
  return { from: (table: string) => { queries.push(['from', table]); return builder } }
}

const get = (guardId = GUARD, kind = 'missed') =>
  GET(new Request(`http://localhost/api/sa-inspections/guard-soundoffs?${new URLSearchParams({ guardId, kind })}`))

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ now: new Date('2026-11-04T04:00:00Z'), toFake: ['Date'] })
  queries = []
  result = { data: ROWS, error: null }
  requireSaOrAdmin.mockResolvedValue({ userId: 'u1' })
  requireSectionView.mockResolvedValue({ ok: true })
  createClient.mockImplementation(async () => client())
})
afterEach(() => { vi.useRealTimers() })

describe('GET /api/sa-inspections/guard-soundoffs', () => {
  it('SA: returns that guard\'s missed sound-offs of the last 30 days, newest first, uncached', async () => {
    expect(dynamic).toBe('force-dynamic')
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ ok: true, data: ROWS })
    expect(requireSectionView).toHaveBeenCalledWith('reports-sa')
    expect(queries).toEqual([
      ['from', 'v_dtr_noncompliance_incidents'],
      ['select', 'incident_date, incident_type'],
      ['eq', 'guard_id', GUARD],
      ['in', 'incident_type', ['missing_start', 'missing_end', 'missed_day_off_soundoff', 'sa_corrected_no_soundoff']],
      ['gte', 'incident_date', '2026-10-05'],
      ['order', 'incident_date', { ascending: false }],
    ])
  })

  it('SA: the incorrect list reads that guard\'s incorrect-sound-off edits of the last 30 days', async () => {
    const res = await get(GUARD, 'incorrect')
    expect(res.status).toBe(200)
    expect(queries).toEqual([
      ['from', 'dtr_entries'],
      ['select', 'id, work_date, shift, status, edit_reason_detail, manually_edited_at'],
      ['eq', 'guard_id', GUARD],
      ['eq', 'edit_reason_code', 'incorrect_soundoff_data'],
      ['gte', 'work_date', '2026-10-05'],
      ['order', 'work_date', { ascending: false }],
    ])
  })

  it.each([
    ['a plain guard', 403, () => requireSaOrAdmin.mockRejectedValue(new Error('Forbidden: SA or admin role required'))],
    ['an admin without the SA reports section', 403, () => requireSectionView.mockResolvedValue({ ok: false, error: 'Your classification does not have access to this section' })],
    ['no session', 401, () => requireSaOrAdmin.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))],
  ])('refuses %s with %i and reads nothing', async (_who, status, deny) => {
    deny()
    const res = await get()
    expect(res.status).toBe(status)
    expect(await res.json()).not.toHaveProperty('data')
    expect(createClient).not.toHaveBeenCalled()
  })

  it.each([
    ['a guard id that is not a uuid', 'g1', 'missed'],
    ['an unknown list', GUARD, 'all'],
  ])('answers 400 to %s, before the gate and any read', async (_what, guardId, kind) => {
    const res = await get(guardId, kind)
    expect(res.status).toBe(400)
    expect(requireSaOrAdmin).not.toHaveBeenCalled()
    expect(createClient).not.toHaveBeenCalled()
  })

  it('answers a failed read with 500 and a fixed message, never the database\'s own', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    result = { data: null, error: { code: 'XX000', message: 'relation secret_table does not exist' } }
    const res = await get()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "Couldn't load sound-offs." })
    spy.mockRestore()
  })
})
