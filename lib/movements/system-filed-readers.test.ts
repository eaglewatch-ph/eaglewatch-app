import { describe, it, expect } from 'vitest'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { KEEP_NON_SYSTEM_FILED_AOS_OR, isSystemFiledAo } from './system-filed'
import { getCurrentAoMovementId } from './current-ao'
import { DUPLICATE_IGNORED_REVIEW_STATUSES, findDuplicateMovement } from './duplicate'

// A recording, filter-aware fake of the PostgREST builder: it applies the equality filters,
// `.not(col, 'in', '(a,b)')` and the shared KEEP filter the way the database would, and returns
// the first row by the requested ordering (newest first when ordered desc). `.not` used to be a
// no-op here, so a test of an exclusion would have passed vacuously; any other `.not` operator
// now throws instead of silently matching everything.
type Row = Record<string, unknown>
function fakeSupabase(rows: Row[]) {
  return {
    from: () => {
      let result = [...rows]
      const orders: Array<{ col: string; asc: boolean }> = []
      const b: Record<string, unknown> = {}
      for (const k of ['select', 'in', 'gte', 'lte', 'limit']) b[k] = () => b
      b.not = (col: string, op: string, val: string) => {
        if (op !== 'in') throw new Error(`fake .not: unsupported operator ${op}`)
        // PostgREST list literal: `(a,b)` or `("a","b")`.
        const banned = val.replace(/^\(|\)$/g, '').split(',').map((v) => v.trim().replace(/^"|"$/g, ''))
        result = result.filter((r) => !banned.includes(String(r[col])))
        return b
      }
      b.eq = (col: string, val: unknown) => { result = result.filter((r) => r[col] === val); return b }
      b.is = (col: string, val: unknown) => { result = result.filter((r) => (r[col] ?? null) === val); return b }
      b.or = (filter: string) => {
        if (filter === KEEP_NON_SYSTEM_FILED_AOS_OR) result = result.filter((r) => !isSystemFiledAo(r))
        // the older-than bound: created_at.lt."X",and(created_at.eq."X",id.lt."Y")
        const older = /^created_at\.lt\."([^"]*)",and\(created_at\.eq\."\1",id\.lt\."([^"]*)"\)$/.exec(filter)
        if (older) result = result.filter((r) => String(r.created_at) < older[1] || (r.created_at === older[1] && String(r.id) < older[2]))
        return b
      }
      b.order = (col: string, o?: { ascending?: boolean }) => { orders.push({ col, asc: o?.ascending !== false }); return b }
      b.maybeSingle = () => {
        for (const { col, asc } of [...orders].reverse()) {
          result.sort((x, y) => (String(x[col]) < String(y[col]) ? -1 : String(x[col]) > String(y[col]) ? 1 : 0) * (asc ? 1 : -1))
        }
        return Promise.resolve({ data: result[0] ?? null, error: null })
      }
      return b
    },
  }
}

const importAo = {
  id: 'mv-import', guard_id: 'g1', movement_type: 'assignment_order', effective_date: '2026-11-05', detachment_id: 'd1',
  review_status: 'acknowledged', duplicate_of: null, created_at: '2026-11-05T01:00:00Z', submitted_by: SYSTEM_ACTOR_ID,
  notes: 'Auto-filed by roster reseed — sheet moved status on_sick_leave → on_duty',
}
const realAo = {
  id: 'mv-real', guard_id: 'g1', movement_type: 'assignment_order', effective_date: '2026-11-05', detachment_id: 'd1',
  review_status: 'deployed', duplicate_of: null, created_at: '2026-11-05T03:00:00Z', submitted_by: 'user-1', notes: null,
}

describe('findDuplicateMovement ignores system-filed AO/borrowed rows', () => {
  it('import first, real AO second -> NOT a duplicate (the real AO is applied normally)', async () => {
    const dup = await findDuplicateMovement(fakeSupabase([importAo]), 'g1', 'assignment_order', '2026-11-05', 'd1')
    expect(dup).toBeNull()
  })

  it('real AO first, import second -> the real AO is still the canonical match for a later real filing', async () => {
    const dup = await findDuplicateMovement(fakeSupabase([realAo, importAo]), 'g1', 'assignment_order', '2026-11-05', 'd1')
    expect(dup).toBe('mv-real')
  })

  it('a system-filed borrowed return never counts either', async () => {
    const borrowed = { ...importAo, id: 'mv-b', movement_type: 'on_duty_borrowed' }
    expect(await findDuplicateMovement(fakeSupabase([borrowed]), 'g1', 'on_duty_borrowed', '2026-11-05', 'd1')).toBeNull()
  })

  it('two real AOs still collide (control: normal duplicate detection is intact)', async () => {
    const second = { ...realAo, id: 'mv-real-2', created_at: '2026-11-05T04:00:00Z' }
    expect(await findDuplicateMovement(fakeSupabase([realAo, second]), 'g1', 'assignment_order', '2026-11-05', 'd1')).toBe('mv-real')
  })

  it('a row with no submitter is a real row and still collides', async () => {
    const legacy = { ...realAo, id: 'mv-legacy', submitted_by: null }
    expect(await findDuplicateMovement(fakeSupabase([legacy]), 'g1', 'assignment_order', '2026-11-05', 'd1')).toBe('mv-legacy')
  })
})

// Q-A (PR 4 T24): a cancelled or withdrawn movement is void, so it is never "the existing record" a
// re-file collides with. The same predicate is in gm_file_movement step 5 (pinned by
// __tests__/duplicate-predicate-parity.test.ts). `duplicate_of IS NULL` stays: the match is a canonical.
describe('findDuplicateMovement ignores cancelled and withdrawn rows', () => {
  const tuple = ['g1', 'assignment_order', '2026-11-05', 'd1'] as const
  const base = { ...realAo, review_status: 'acknowledged' }

  it('the ignored statuses are exactly cancelled and withdrawn', () => {
    expect([...DUPLICATE_IGNORED_REVIEW_STATUSES]).toEqual(['cancelled', 'withdrawn'])
  })

  it.each(['cancelled', 'withdrawn'])('a %s row alone is NOT a duplicate (a re-file applies normally)', async (status) => {
    const voided = { ...base, id: 'mv-void', review_status: status }
    expect(await findDuplicateMovement(fakeSupabase([voided]), ...tuple)).toBeNull()
  })

  it.each(['cancelled', 'withdrawn'])('a %s row older than a live one: the LIVE row is the canonical match', async (status) => {
    const voided = { ...base, id: 'mv-void', review_status: status, created_at: '2026-11-05T01:00:00Z' }
    const live = { ...base, id: 'mv-live', created_at: '2026-11-05T02:00:00Z' }
    expect(await findDuplicateMovement(fakeSupabase([voided, live]), ...tuple)).toBe('mv-live')
  })

  // CONTROL: every other status still collides, so the exclusion is exactly those two.
  it.each(['pending', 'acknowledged', 'flagged', 'needs_review', 'approved_back_to_duty', 'back_to_duty', 'deployed', 'borrowed'])(
    'a live %s row still matches (control)',
    async (status) => {
      const live = { ...base, id: 'mv-live', review_status: status }
      expect(await findDuplicateMovement(fakeSupabase([live]), ...tuple)).toBe('mv-live')
    },
  )

  it('a parked duplicate (duplicate_of set) is never the canonical, whatever its status', async () => {
    const parked = { ...base, id: 'mv-parked', review_status: 'needs_review', duplicate_of: 'mv-orig' }
    expect(await findDuplicateMovement(fakeSupabase([parked]), ...tuple)).toBeNull()
  })
})

describe('findDuplicateMovement olderThan (the review funnel\'s park bound)', () => {
  const tuple = ['g1', 'assignment_order', '2026-11-05', 'd1'] as const
  const base = { guard_id: 'g1', movement_type: 'assignment_order', effective_date: '2026-11-05', detachment_id: 'd1', review_status: 'pending', duplicate_of: null, submitted_by: 'user-1', notes: null }
  const older = { ...base, id: 'mv-b', created_at: '2026-11-05T01:00:00.000001+00:00' }
  const newer = { ...base, id: 'mv-d', created_at: '2026-11-05T03:00:00.000000+00:00' }

  // Catches the park dead end: a row outside the canonical set (a reset row with duplicate_of still set) has only a NEWER canonical twin; unbounded, the
  // lookup returns it and the app sends a park the database refuses on every retry.
  it('a twin filed AFTER the row is not its original', async () => {
    expect(await findDuplicateMovement(fakeSupabase([newer]), ...tuple, { createdAt: '2026-11-05T02:00:00.000000+00:00', id: 'mv-c' })).toBeNull()
    expect(await findDuplicateMovement(fakeSupabase([newer]), ...tuple)).toBe('mv-d') // control: the pre-filing warning (no bound) still sees it
  })

  it('an older twin is the original (the oldest of them)', async () => {
    expect(await findDuplicateMovement(fakeSupabase([newer, older]), ...tuple, { createdAt: '2026-11-05T02:00:00.000000+00:00', id: 'mv-c' })).toBe('mv-b')
  })

  // Same-transaction inserts share created_at: the id breaks the tie the way gm_review_movement does.
  it('equal created_at: only the smaller id is older', async () => {
    const at = '2026-11-05T02:00:00.000000+00:00'
    const lower = { ...base, id: 'mv-a', created_at: at }
    const higher = { ...base, id: 'mv-z', created_at: at }
    expect(await findDuplicateMovement(fakeSupabase([higher]), ...tuple, { createdAt: at, id: 'mv-m' })).toBeNull()
    expect(await findDuplicateMovement(fakeSupabase([lower, higher]), ...tuple, { createdAt: at, id: 'mv-m' })).toBe('mv-a')
  })
})

describe('getCurrentAoMovementId skips system-filed AOs', () => {
  it('the newest REAL AO wins over a newer system-filed one', async () => {
    const newerImport = { ...importAo, effective_date: '2026-11-06' }
    expect(await getCurrentAoMovementId(fakeSupabase([newerImport, realAo]), 'g1')).toBe('mv-real')
  })

  it('a guard whose only AO is system-filed has no current AO', async () => {
    expect(await getCurrentAoMovementId(fakeSupabase([importAo]), 'g1')).toBeNull()
  })

  it('a real AO with no submitter still counts', async () => {
    expect(await getCurrentAoMovementId(fakeSupabase([{ ...realAo, submitted_by: null }]), 'g1')).toBe('mv-real')
  })
})
