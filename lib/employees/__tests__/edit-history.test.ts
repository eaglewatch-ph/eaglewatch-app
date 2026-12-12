import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

// The employee edit history reader (#2746). Each test names the production failure it catches.

type Row = {
  id: number
  employee_id: string
  op: 'insert' | 'update' | 'delete'
  changed_at: string
  actor_id: string | null
  impersonator_id: string | null
  changes: Record<string, unknown>
  bookkeeping: boolean
}

const EMP = '11111111-1111-4111-8111-111111111111'
const ED_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ED_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ED_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const m = vi.hoisted(() => ({
  adminOk: true,
  rateAllowed: true,
  isAdmin: true,
  hrView: true,
  createAdminClient: vi.fn(),
  history: [] as unknown[],
  /** Override a table's whole reply (a failed read). */
  reply: {} as Record<string, { data: unknown; error: unknown; status?: number }>,
  profiles: [] as unknown[],
  employees: [] as unknown[],
  orFilters: [] as string[],
  /** The by-account filters (actor OR impersonator) the account reader asked for. */
  accountFilters: [] as string[],
  /** Every ORDER BY the history reads asked for, in call order (column, ascending). */
  orders: [] as Array<[string, boolean]>,
  /** The column list of every history read (the by-account context reads must carry no `changes` payload). */
  selects: [] as string[],
  detachments: [] as unknown[],
  stores: [] as unknown[],
  gateCalls: [] as unknown[],
}))

vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async (...args: unknown[]) => {
    m.gateCalls.push(args)
    return { allowed: m.rateAllowed }
  },
  rateLimitError: () => ({ error: 'rate_limit_exceeded', message: 'Slow down', retryAfter: 5 }),
}))
vi.mock('@/lib/auth', () => ({
  requireUser: async () => ({ id: 'caller-1' }),
  requireAdmin: async () => {
    if (!m.adminOk) throw new Error('Forbidden: admin role required')
  },
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({ isAdmin: m.isAdmin }),
  canViewSection: () => m.hrView,
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    m.createAdminClient()
    return fakeAdmin()
  },
}))

// A PostgREST stand-in: the history table evaluates the exact keyset filter the reader builds, over raw timestamp TEXT.
function fakeAdmin() {
  return {
    from(table: string) {
      const q: { eq: Record<string, unknown>; or: string | null; account: string | null; limit: number | null; inIds: string[] | null; gte: string | null; lte: string | null; range: [number, number] | null; asc: boolean; select: string } =
        { eq: {}, or: null, account: null, limit: null, inIds: null, gte: null, lte: null, range: null, asc: false, select: '' }
      const run = () => {
        const override = m.reply[table]
        if (override) return { status: 200, ...override }
        if (table === 'profiles') return { data: m.profiles, error: null, status: 200 }
        if (table === 'employees') return { data: m.employees, error: null, status: 200 }
        if (table === 'detachments') return { data: m.detachments, error: null, status: 200 }
        if (table === 'stores') return { data: m.stores, error: null, status: 200 }
        let rows = (m.history as Row[]).filter((r) =>
          (q.account ? r.actor_id === q.account || r.impersonator_id === q.account : q.inIds ? q.inIds.includes(r.employee_id) : r.employee_id === q.eq.employee_id) &&
          r.bookkeeping === q.eq.bookkeeping &&
          (q.gte === null || r.changed_at >= q.gte) &&
          (q.lte === null || r.changed_at <= q.lte))
        if (q.or) {
          // older-than keyset (paging) or newer-than keyset (the context read that anchors a save)
          const mt = /^changed_at\.(lt|gt)\."([^"]+)",and\(changed_at\.eq\."\2",id\.\1\.(\d+)\)$/.exec(q.or)
          if (!mt) throw new Error(`unexpected keyset filter: ${q.or}`)
          const [, dir, at, id] = mt
          rows = rows.filter((r) =>
            dir === 'lt' ? r.changed_at < at || (r.changed_at === at && r.id < Number(id)) : r.changed_at > at || (r.changed_at === at && r.id > Number(id)))
        }
        rows = [...rows].sort((a, b) => (a.changed_at === b.changed_at ? b.id - a.id : a.changed_at < b.changed_at ? 1 : -1))
        if (q.asc) rows.reverse()
        if (table === 'employee_edit_history') m.selects.push(q.select)
        if (q.range) return { data: rows.slice(q.range[0], q.range[1] + 1), error: null, status: 200 }
        return { data: rows.slice(0, q.limit ?? rows.length), error: null, status: 200 }
      }
      const b: Record<string, unknown> = {
        select: (cols: string) => ((q.select = cols), b),
        in: (_c: string, ids: string[]) => ((q.inIds = ids), b),
        gte: (_c: string, v: string) => ((q.gte = v), b),
        lte: (_c: string, v: string) => ((q.lte = v), b),
        range: (from: number, to: number) => ((q.range = [from, to]), b),
        eq: (c: string, v: unknown) => ((q.eq[c] = v), b),
        or: (s: string) => {
          const acct = /^actor_id\.eq\.([^,]+),impersonator_id\.eq\.\1$/.exec(s)
          if (table === 'employee_edit_history' && acct) {
            q.account = acct[1]
            m.accountFilters.push(s)
          } else if (table === 'employee_edit_history') {
            q.or = s
            m.orFilters.push(s)
          }
          return b
        },
        order: (c: string, o: { ascending: boolean }) => {
          if (table === 'employee_edit_history') m.orders.push([c, o.ascending])
          if (c === 'changed_at') q.asc = o.ascending
          return b
        },
        limit: (n: number) => ((q.limit = n), b),
        then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, bad),
      }
      return b
    },
  }
}

import { readAccountEditHistory, readEmployeeEditHistory } from '../edit-history'
import { editorLabel, formatChange, parseCursor, attributionLabel, type EditorDirectory } from '../edit-history-pure'
import { loadOlderEmployeeEditHistory } from '@/app/dashboard/admin/human-resources/employees/[id]/edit-history-actions'
import { loadAccountEditHistory } from '@/app/dashboard/admin/users/account-edit-history-actions'

function row(id: number, changedAt: string, extra: Partial<Row> = {}): Row {
  return {
    id,
    employee_id: EMP,
    op: 'update',
    changed_at: changedAt,
    actor_id: ED_A,
    impersonator_id: null,
    changes: { position: { old: 'Guard', new: 'SG' } },
    bookkeeping: false,
    ...extra,
  }
}

/** A row by its own editor, so grouping (one editor within 60 s = one entry) never merges it: the paging tests below read rows, not groups. */
function solo(id: number, changedAt: string, extra: Partial<Row> = {}): Row {
  return row(id, changedAt, { actor_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`, ...extra })
}

beforeEach(() => {
  m.adminOk = true
  m.rateAllowed = true
  m.isAdmin = true
  m.hrView = true
  m.createAdminClient.mockClear()
  m.history = []
  m.reply = {}
  m.profiles = [{ id: ED_A, full_name: 'Maria Santos', email: 'maria@example.test', roles: ['admin'], status: 'active' }]
  m.employees = []
  m.orFilters = []
  m.accountFilters = []
  m.orders = []
  m.selects = []
  m.detachments = []
  m.stores = []
  m.gateCalls = []
})

describe('editorLabel', () => {
  const profile = (id: string, roles: string[] = ['super_admin']) => ({ id, full_name: `Acct ${id.slice(0, 1)}`, email: `${id.slice(0, 1)}@example.test`, roles })
  const emp = (id: string, userId: string | null, linked: string[] = []) => ({
    id, full_name: `Emp ${id}`, position: 'HR Officer', status: 'on_duty', user_id: userId, linked_user_ids: linked,
  })
  const dir = (employees: ReturnType<typeof emp>[], profiles = [profile(ED_A)]): EditorDirectory => ({
    profiles: new Map(profiles.map((p) => [p.id, p])),
    employees,
  })

  // Failure: the history names the wrong or a stale editor (frozen at edit time, or a guessed one of two legacy duplicates).
  it('linked employee -> "Name · Position · Status", read from the live record', () => {
    expect(editorLabel(ED_A, dir([emp('e1', ED_A)]))).toBe('Emp e1 · HR Officer · On Duty')
  })
  it('the primary user_id holder wins over an alias holder', () => {
    expect(editorLabel(ED_A, dir([emp('e1', ED_B, [ED_A]), emp('e2', ED_A)]))).toBe('Emp e2 · HR Officer · On Duty')
  })
  it('a lone alias-only match is used; two alias-only matches are ambiguous -> account role fallback', () => {
    expect(editorLabel(ED_A, dir([emp('e1', ED_B, [ED_A])]))).toBe('Emp e1 · HR Officer · On Duty')
    expect(editorLabel(ED_A, dir([emp('e1', ED_B, [ED_A]), emp('e2', ED_C, [ED_A])]))).toBe('Acct a · Super Admin')
  })
  it('no employee record -> account name and role', () => {
    expect(editorLabel(ED_A, dir([]))).toBe('Acct a · Super Admin')
  })
  it('NULL actor and the system account -> "System"; an id nothing resolves -> "Deleted account"', () => {
    expect(editorLabel(null, dir([]))).toBe('System')
    expect(editorLabel(SYSTEM_ACTOR_ID, dir([]))).toBe('System')
    expect(editorLabel(ED_C, dir([]))).toBe('Deleted account')
  })
  // Failure: an impersonated edit credited to the target alone hides the super admin who made it.
  it('an impersonated edit names the target and the admin behind it', () => {
    const d = dir([], [profile(ED_A, ['guard']), profile(ED_B)])
    expect(attributionLabel(ED_A, ED_B, d)).toBe('Acct a · Guard (signed in as Acct a by Acct b)')
  })
})

describe('formatChange', () => {
  // Failure: a government ID / bank value shown to HR. A withheld field has no value in the row, and must render none.
  it('{"withheld":true} -> "changed", with no value', () => {
    expect(formatChange('sss_number', { withheld: true })).toEqual({ field: 'sss_number', label: 'SSS number', withheld: true, text: 'changed' })
  })
  it('a value field reads old -> new', () => {
    expect(formatChange('position', { old: 'Guard', new: 'SG' }).text).toBe('Guard → SG')
  })

  // Failure (#3202): the history shows "Created at set to 2026-12-07T09:14:10.854+00:00", UTC digits no one reads as PHT.
  it('a timestamptz value reads as a PHT date and time', () => {
    expect(formatChange('created_at', { new: '2026-12-07T09:14:10.854+00:00' }).text).toBe('set to Dec 7, 2026, 5:14 PM')
  })
  // Failure (#3202): "Employment type set to field_employee" instead of the label the form shows.
  it('an enum key reads as the label the form and profile use; an unknown key stays as stored', () => {
    expect(formatChange('employment_type', { old: 'office_employee', new: 'field_employee' }).text).toBe('Office Employee → Field Employee')
    expect(formatChange('employee_type', { old: 'guard', new: 'sa' }).text).toBe('Guard → Security Assistant')
    expect(formatChange('civil_status', { new: 'single' }).text).toBe('set to Single')
    expect(formatChange('employment_type', { new: 'regular' }).text).toBe('set to regular')
  })
  // Failure (#3202): a date-only value parsed as local midnight / UTC shows the previous day.
  it('a date-only value is a PHT calendar day with no day shift', () => {
    expect(formatChange('start_date', { old: '2026-01-01', new: '2026-12-31' }).text).toBe('January 1, 2026 → December 31, 2026')
  })
})

describe('parseCursor', () => {
  // Failure: a cursor the browser controls reaching .or() unvalidated (filter injection), or a +00:00 cursor wrongly refused.
  it('accepts the raw PostgREST text with a +00:00 offset and microseconds', () => {
    expect(parseCursor({ changedAt: '2026-12-07T10:20:30.123456+00:00', id: 7 })).toEqual({ changedAt: '2026-12-07T10:20:30.123456+00:00', id: 7 })
  })
  it('rejects a malformed timestamp, an injected filter and a non-positive / fractional id', () => {
    expect(parseCursor({ changedAt: '2026-12-07"),id.gt.0,and(x.eq."1', id: 1 })).toBeNull()
    expect(parseCursor({ changedAt: 'yesterday', id: 1 })).toBeNull()
    expect(parseCursor({ changedAt: '2026-12-07T10:20:30+00:00', id: 0 })).toBeNull()
    expect(parseCursor({ changedAt: '2026-12-07T10:20:30+00:00', id: 1.5 })).toBeNull()
    expect(parseCursor({ changedAt: '2026-12-07T10:20:30+00:00', id: '5' })).toBeNull()
  })
})

describe('readEmployeeEditHistory', () => {
  // Failure: entries skipped or repeated at a page boundary (ties on changed_at), or two edits less than 1 ms apart merged by a
  // JS Date round trip.
  it('keyset paging returns every row exactly once across tied changed_at, microseconds kept', async () => {
    const tie = '2026-12-07T10:20:30.123456+00:00'
    m.history = [
      solo(1, '2026-12-07T09:00:00.000001+00:00'),
      solo(2, tie),
      solo(3, tie),
      solo(4, tie),
      solo(5, '2026-12-07T10:20:30.123789+00:00'), // same millisecond as the tie group: a Date round trip would merge them
      solo(6, '2026-12-07T11:00:00.5+00:00'),
    ]
    const seen: number[] = []
    let cursor = null as { changedAt: string; id: number } | null
    for (let i = 0; i < 10; i++) {
      const page = await readEmployeeEditHistory(EMP, { limit: 2, cursor })
      if (!page.ok) throw new Error('read failed')
      seen.push(...page.entries.map((e) => e.id))
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(seen).toEqual([6, 5, 4, 3, 2, 1])
    expect(m.orFilters.every((f) => f.includes('+00:00'))).toBe(true)
  })

  // Failure: the id tiebreak dropped from the query (the fake sorts on its own), so a page boundary inside tied changed_at skips edits.
  it('asks for changed_at DESC then id DESC on every page', async () => {
    m.history = [solo(1, '2026-12-07T09:00:00+00:00'), solo(2, '2026-12-07T09:00:00+00:00'), solo(3, '2026-12-07T09:00:00+00:00')]
    const first = await readEmployeeEditHistory(EMP, { limit: 2 })
    if (!first.ok) throw new Error('read failed')
    await readEmployeeEditHistory(EMP, { limit: 2, cursor: first.nextCursor })
    expect(m.orders).toEqual([['changed_at', false], ['id', false], ['changed_at', false], ['id', false]])
  })

  // Failure (#3137): one Save of the Edit form shows as three history entries (main update, link prune, posting RPC).
  describe('one Save = one entry', () => {
    const at = (s: number) => `2026-12-07T10:00:${String(s).padStart(2, '0')}.000000+00:00`
    const read = async (limit = 50, cursor: { changedAt: string; id: number } | null = null) => {
      const page = await readEmployeeEditHistory(EMP, { limit, cursor })
      if (!page.ok) throw new Error('read failed')
      return page
    }

    it('three rows of one editor within 60 s are ONE entry: newest time and id, first old, last new, every field', async () => {
      m.history = [
        row(3, at(20), { changes: { detachment_id: { old: null, new: 'x' }, position: { old: 'SG', new: 'Supervisor' } } }),
        row(2, at(10), { changes: { position: { old: 'Guard', new: 'SG' }, sss_number: { withheld: true } } }),
        row(1, at(0), { changes: { contact_number: { old: '1', new: '2' } } }),
      ]
      const page = await read()
      expect(page.entries).toHaveLength(1)
      expect(page.entries[0]).toMatchObject({ id: 3, op: 'update', changedAt: at(20) })
      expect(page.entries[0].changes.map((c) => [c.field, c.text])).toEqual([
        ['contact_number', '1 → 2'],
        ['position', 'Guard → Supervisor'],
        ['sss_number', 'changed'],
        ['detachment_id', 'set to x'],
      ])
    })

    // Failure: a field changed and set back inside one Save reads "Guard → Guard" / "empty → empty" (the merge keeps the oldest old and newest new).
    it('a field changed and set back in the same group keeps its line, worded as set back, never "X → X"', async () => {
      m.history = [
        row(3, at(40), { changes: { position: { old: 'SG', new: 'Guard' }, linked_user_ids: { old: [ED_C], new: [] } } }),
        row(2, at(5), { changes: { position: { old: 'Guard', new: 'SG' }, linked_user_ids: { old: [], new: [ED_C] } } }),
      ]
      const page = await read()
      expect(page.entries).toHaveLength(1)
      expect(page.entries[0].changes.map((c) => [c.field, c.text])).toEqual([
        ['position', 'changed, then set back to Guard'],
        ['linked_user_ids', 'changed, then set back to empty'],
      ])

      // Different stored values that render alike (two accounts with one display name; null vs '') are NOT "set back": the record moved.
      expect(formatChange('user_id', { old: ED_A, new: ED_B }, () => 'Maria Santos').text).toBe('changed')
      expect(formatChange('position', { old: null, new: '' }).text).toBe('changed')
    })

    it('a withheld occurrence keeps the field withheld; an insert in the group makes it a "Record created"', async () => {
      m.history = [
        row(2, at(5), { changes: { sss_number: { withheld: true } } }),
        row(1, at(0), { op: 'insert', changes: { sss_number: { new: '123-45' } } }),
      ]
      const page = await read()
      expect(page.entries).toHaveLength(1)
      expect(page.entries[0].op).toBe('insert')
      expect(page.entries[0].changes).toEqual([{ field: 'sss_number', label: 'SSS number', withheld: true, text: 'changed' }])
    })

    it('a different editor, a different impersonator, more than 60 s from the NEWEST row, or a delete stay separate', async () => {
      m.history = [
        row(9, at(59), { op: 'delete', changes: {} }), // a delete stands alone, even next to the same editor
        row(8, at(58)),
        row(7, at(50), { actor_id: ED_B }), // other editor
        row(6, at(45), { actor_id: ED_B, impersonator_id: ED_C }), // same actor, other impersonator
        row(5, at(40), { actor_id: ED_B, impersonator_id: ED_C }),
      ]
      expect((await read()).entries.map((e) => [e.id, e.op])).toEqual([[9, 'delete'], [8, 'update'], [7, 'update'], [6, 'update']])
      // anchored on the newest, not chained: 0 s, 40 s and 80 s are 20 s apart each but span 80 s
      m.history = [row(3, at(0)), row(2, '2026-12-07T09:59:20.000000+00:00'), row(1, '2026-12-07T09:58:40.000000+00:00')]
      expect((await read()).entries.map((e) => e.id)).toEqual([3, 1])
    })

    // Failure (h17): a Save split across the page limit shows as two entries, or a page drops / repeats rows of the group.
    it('a group split across the page limit comes back whole; the cursor sits on its last row; page 2 starts at the next row', async () => {
      m.history = [
        row(6, at(50), { actor_id: ED_B }),
        row(5, at(30)),
        row(4, at(20)),
        row(3, at(10)), // row limit + 1 (limit 2 -> rows 6,5 on the page, 4 is the extra): same editor within 60 s of 5
        row(2, at(5)),
        row(1, '2026-12-07T09:00:00.000000+00:00'), // a different hour: its own entry
      ]
      for (const limit of [2, 3]) {
        // limit 2: the page holds rows 6,5 and the extra row 4 joins group {5}; limit 3: rows 6,5,4 and the extra row 3 joins {5,4}
        const p1 = await read(limit)
        expect(p1.entries.map((e) => e.id)).toEqual([6, 5])
        expect(p1.entries[1].changedAt).toBe(at(30))
        expect(p1.nextCursor).toEqual({ changedAt: at(5), id: 2 })
        const p2 = await read(limit, p1.nextCursor)
        expect(p2.entries.map((e) => e.id)).toEqual([1])
        expect(p2.nextCursor).toBeNull()
      }
    })

    // Failure: a page that ends exactly at a group boundary is extended anyway, absorbing a row of another editor.
    it('a page whose next row does not join keeps its plain cursor', async () => {
      m.history = [row(3, at(30)), row(2, at(20)), row(1, at(10), { actor_id: ED_C })]
      const p1 = await read(2)
      expect(p1.entries.map((e) => e.id)).toEqual([3])
      expect(p1.nextCursor).toEqual({ changedAt: at(20), id: 2 })
      expect((await read(2, p1.nextCursor)).entries.map((e) => e.id)).toEqual([1])
    })

    // Failure: a bulk run past one extension read (> 150 rows by one editor in 60 s) drops its tail or loops on the same cursor.
    it('a run longer than one extension read is split at the extension end, every row once', async () => {
      m.history = Array.from({ length: 205 }, (_, i) => row(205 - i, `2026-12-07T10:00:00.${String(999 - i).padStart(3, '0')}000+00:00`))
      const p1 = await read(100)
      expect(p1.entries.map((e) => e.id)).toEqual([205])
      expect(p1.nextCursor).not.toBeNull()
      expect(p1.nextCursor!.id).toBe(205 - 100 - 101 + 1) // 100 on the page + 101 absorbed -> the 201st row, id 5
      const p2 = await read(100, p1.nextCursor)
      expect(p2.entries.map((e) => e.id)).toEqual([4])
      expect(p2.nextCursor).toBeNull()
    })
  })

  // Failure: a transfer reads "Detachment <uuid> -> <uuid>" and a Make primary reads "Name -> Name" (both logins resolve to one employee).
  it('names detachments and stores, labels accounts by email, and falls back to the id for a missing row', async () => {
    const DET_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const DET_GONE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const STORE_A = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    m.detachments = [{ id: DET_A, name: 'Detachment North' }]
    m.stores = [{ id: STORE_A, name: 'Store One' }]
    m.profiles = [
      { id: ED_A, full_name: 'Maria Santos', email: 'maria@example.test', roles: ['admin'], status: 'active' },
      { id: ED_B, full_name: 'Maria Santos', email: 'maria.alt@example.test', roles: ['admin'], status: 'active' },
    ]
    m.employees = [{ id: 'e1', full_name: 'Maria Santos', position: 'HR Officer', status: 'on_duty', user_id: ED_B, linked_user_ids: [ED_A] }]
    m.history = [
      row(1, '2026-12-07T09:00:00+00:00', {
        changes: {
          detachment_id: { old: DET_GONE, new: DET_A },
          store_id: { old: null, new: STORE_A },
          user_id: { old: ED_A, new: ED_B },
        },
      }),
    ]
    const page = await readEmployeeEditHistory(EMP)
    if (!page.ok) throw new Error('read failed')
    const text = Object.fromEntries(page.entries[0].changes.map((c) => [c.field, c.text]))
    expect(text).toEqual({
      detachment_id: `${DET_GONE} → Detachment North`,
      store_id: 'set to Store One',
      user_id: 'maria@example.test → maria.alt@example.test',
    })

    // Both logins deleted since (the employee row still lists them in linked_user_ids): the line still tells the two apart.
    m.profiles = []
    const gone = await readEmployeeEditHistory(EMP)
    if (!gone.ok) throw new Error('read failed')
    expect(gone.entries[0].changes.find((c) => c.field === 'user_id')?.text).toBe(`Deleted account (${ED_A}) → Deleted account (${ED_B})`)
  })

  // Failure: the header / default list showing a system stamp (training sync, links version) as "last edited".
  it('the default read skips bookkeeping-only entries; the toggle read returns only those', async () => {
    m.history = [
      row(1, '2026-12-07T09:00:00+00:00'),
      row(2, '2026-12-07T10:00:00+00:00', { bookkeeping: true, changes: { training_enrollment_synced_at: { withheld: true } } }),
    ]
    const main = await readEmployeeEditHistory(EMP)
    const book = await readEmployeeEditHistory(EMP, { bookkeeping: true })
    expect(main.ok && main.entries.map((e) => e.id)).toEqual([1])
    expect(book.ok && book.entries.map((e) => e.id)).toEqual([2])
  })

  it('renders a withheld field as "changed" and resolves the editor live', async () => {
    m.history = [row(1, '2026-12-07T09:00:00+00:00', { changes: { sss_number: { withheld: true } } })]
    m.employees = [{ id: 'e1', full_name: 'Maria Santos', position: 'HR Officer', status: 'on_duty', user_id: ED_A, linked_user_ids: [] }]
    const page = await readEmployeeEditHistory(EMP)
    if (!page.ok) throw new Error('read failed')
    expect(page.entries[0].editor).toBe('Maria Santos · HR Officer · On Duty')
    expect(page.entries[0].changes).toEqual([{ field: 'sss_number', label: 'SSS number', withheld: true, text: 'changed' }])
  })

  // Failure: a dead connection read as "no edits yet" (or every editor as "Deleted account").
  it.each([
    ['history .error', { employee_edit_history: { data: null, error: { code: '57014' } } }],
    ['history no response', { employee_edit_history: { data: null, error: null, status: 0 } }],
    ['profiles no response', { profiles: { data: null, error: null, status: 0 } }],
    ['employees .error', { employees: { data: null, error: { code: '57014' } } }],
  ])('a failed read (%s) is { ok: false }, never an empty page', async (_n, reply) => {
    m.history = [row(1, '2026-12-07T09:00:00+00:00')]
    m.reply = reply
    expect(await readEmployeeEditHistory(EMP)).toEqual({ ok: false })
  })

  // Failure: the closed employee values reaching a caller who cannot open Edit Employee, through either entry point.
  describe('gate', () => {
    it('a caller without the HR section view throws before the admin client exists', async () => {
      m.hrView = false
      await expect(readEmployeeEditHistory(EMP)).rejects.toThrow()
      expect(m.createAdminClient).not.toHaveBeenCalled()
    })
    it('a non-admin throws before the admin client exists', async () => {
      m.adminOk = false
      await expect(readEmployeeEditHistory(EMP)).rejects.toThrow()
      expect(m.createAdminClient).not.toHaveBeenCalled()
    })
    // Failure: classification-only access (admin_classifications but no admin role) passing canViewSection.
    it('an account holding a classification but no admin role throws before the admin client exists', async () => {
      m.isAdmin = false
      await expect(readEmployeeEditHistory(EMP)).rejects.toThrow()
      expect(m.createAdminClient).not.toHaveBeenCalled()
    })
    it('the "Show older" action is gated the same way', async () => {
      m.hrView = false
      await expect(loadOlderEmployeeEditHistory(EMP, null, false)).rejects.toThrow()
      m.hrView = true
      m.adminOk = false
      await expect(loadOlderEmployeeEditHistory(EMP, null, true)).rejects.toThrow()
      expect(m.createAdminClient).not.toHaveBeenCalled()
    })
    // Failure: arbitrary browser text written to audit_log.resource_id by a rate-limit denial.
    it('the action refuses a malformed employee id before the rate-limit gate sees it', async () => {
      const res = await loadOlderEmployeeEditHistory("x'; drop", null, false)
      expect('error' in res).toBe(true)
      expect(m.gateCalls).toEqual([])
      // A one-element array holding a UUID stringifies to a valid UUID: it must not reach the gate either.
      expect('error' in (await loadOlderEmployeeEditHistory([EMP] as unknown as string, null, false))).toBe(true)
      expect(m.gateCalls).toEqual([])
      expect(m.createAdminClient).not.toHaveBeenCalled()
    })
    it('the action refuses a malformed cursor without querying', async () => {
      const res = await loadOlderEmployeeEditHistory(EMP, { changedAt: 'x"),id.gt.0', id: 1 }, false)
      expect('error' in res).toBe(true)
      expect(m.createAdminClient).not.toHaveBeenCalled()
    })
    // Failure: an unbounded paging loop hammering the service-role read.
    it('the action stops at the rate limit without querying', async () => {
      m.rateAllowed = false
      const res = await loadOlderEmployeeEditHistory(EMP, null, false)
      expect(res).toEqual({ error: 'Slow down' })
      expect(m.createAdminClient).not.toHaveBeenCalled()
    })
    it('the action accepts a +00:00 cursor', async () => {
      m.history = [row(1, '2026-12-07T09:00:00+00:00'), row(2, '2026-12-07T10:00:00+00:00')]
      const res = await loadOlderEmployeeEditHistory(EMP, { changedAt: '2026-12-07T10:00:00+00:00', id: 2 }, false)
      expect('entries' in res && res.entries.map((e) => e.id)).toEqual([1])
    })
  })
})

// #3136: the by-account read behind the Manage Users sheet's "Edits made by this account".
describe('readAccountEditHistory', () => {
  const EMP2 = '22222222-2222-4222-8222-222222222222'
  const GONE = '33333333-3333-4333-8333-333333333333'
  const at = (s: number) => `2026-12-07T10:00:${String(s).padStart(2, '0')}.000000+00:00`

  // Failure: the by-account list (every employee an account edited, closed values included) opens to an admin without the HR section.
  it('an admin without the HR section is refused before any admin client exists, by the reader and by the action', async () => {
    m.hrView = false
    await expect(readAccountEditHistory(ED_A)).rejects.toThrow()
    await expect(loadAccountEditHistory(ED_A, null)).rejects.toThrow()
    expect(m.createAdminClient).not.toHaveBeenCalled()
  })

  // Failure: one officer who saved two employees within a minute reads as ONE entry (the second employee's edit hidden inside the first).
  it('the same editor on two employees within 60 s is two entries; the same employee still groups', async () => {
    m.history = [
      row(4, at(30), { employee_id: EMP2 }),
      row(3, at(20), { employee_id: EMP }),
      row(2, at(10), { employee_id: EMP }), // same employee, same editor: joins row 3
      row(1, at(5), { employee_id: EMP2 }), // EMP2 again but EMP's rows sit between: not adjacent, its own entry
    ]
    const page = await readAccountEditHistory(ED_A)
    if (!page.ok) throw new Error('read failed')
    expect(page.entries.map((e) => [e.id, e.employeeId])).toEqual([[4, EMP2], [3, EMP], [1, EMP2]])
  })

  // Failure: officer A saves a field X -> Y, another editor B changes it Y -> Z, A changes it Z -> W, all within 60 s. A's list showed ONE edit
  // X -> W (A's two rows became adjacent once B's row was filtered out), a change A never made, while the employee's own history shows two saves.
  it('two saves by the account that another editor separates stay two entries, as in the employee history', async () => {
    const chg = (o: string, n: string) => ({ position: { old: o, new: n } })
    m.history = [
      row(3, at(40), { actor_id: ED_A, changes: chg('Z', 'W') }),
      row(2, at(20), { actor_id: ED_B, changes: chg('Y', 'Z') }), // someone else's save in between
      row(1, at(5), { actor_id: ED_A, changes: chg('X', 'Y') }),
      row(9, at(30), { actor_id: ED_B, employee_id: EMP2 }), // another employee's row never splits this employee's group
    ]
    const page = await readAccountEditHistory(ED_A)
    if (!page.ok) throw new Error('read failed')
    expect(page.entries.map((e) => [e.id, e.changes.map((c) => c.text)])).toEqual([[3, ['Z → W']], [1, ['X → Y']]])
  })

  // Failure (R2-B1): the account list cuts a save the employee history keeps whole. A 10:00:00, A 10:00:50, B 10:01:00, A 10:01:10: the employee
  // history is [A 10:01:10] / [B] / [A 10:00:50 + A 10:00:00]; re-splitting the account-only groups showed three A entries.
  it('an intervening editor cuts the account rows exactly where the employee history cuts them, and never leaves one save in two entries', async () => {
    const tm = (min: number, sec: number) => `2026-12-07T10:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.000000+00:00`
    m.history = [
      row(4, tm(1, 10), { actor_id: ED_A }),
      row(3, tm(1, 0), { actor_id: ED_B }),
      row(2, tm(0, 50), { actor_id: ED_A }),
      row(1, tm(0, 0), { actor_id: ED_A }),
    ]
    const page = await readAccountEditHistory(ED_A)
    if (!page.ok) throw new Error('read failed')
    expect(page.entries.map((e) => e.id)).toEqual([4, 2])
    const own = await readEmployeeEditHistory(EMP)
    if (!own.ok) throw new Error('read failed')
    expect(own.entries.map((e) => e.id)).toEqual([4, 3, 2]) // the employee history's saves: the account's two entries are the A ones
  })

  // Failure (R2-F1): page 2's context starts at its own first row, so the row 10:01:10 anchored a save the employee history anchors at 10:02:00
  // ([10:02:00, 10:01:10] / [10:00:30]) and page 2 merged 10:01:10 with 10:00:30.
  it('page 2 anchors a save on the newer rows the page did not read: 10:01:10 is not merged with 10:00:30', async () => {
    const EMP_F = '22222222-2222-4222-8222-222222222222'
    const tm = (min: number, sec: number) => `2026-12-07T10:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.000000+00:00`
    m.history = [
      row(4, tm(2, 0), { employee_id: EMP }),
      row(3, tm(1, 30), { employee_id: EMP_F }),
      row(2, tm(1, 10), { employee_id: EMP }),
      row(1, tm(0, 30), { employee_id: EMP }),
    ]
    const first = await readAccountEditHistory(ED_A, { limit: 2 })
    if (!first.ok) throw new Error('read failed')
    expect(first.entries.map((e) => e.id)).toEqual([4, 3])
    const second = await readAccountEditHistory(ED_A, { limit: 2, cursor: first.nextCursor })
    if (!second.ok) throw new Error('read failed')
    expect(second.entries.map((e) => e.id)).toEqual([2, 1])
  })

  // Failure (R2-B2): two account saves a long way apart pull in the employee's whole history in between (every other editor's rows, with payloads).
  it('reads context only around rows within 60 s of each other, and never the change payloads', async () => {
    m.history = [
      row(5, '2026-12-07T10:00:00.000000+00:00', { actor_id: ED_A }),
      row(4, '2026-06-01T10:00:00.000000+00:00', { actor_id: ED_B }),
      row(3, '2026-03-01T10:00:00.000000+00:00', { actor_id: ED_B }),
      row(2, '2026-01-01T10:00:20.000000+00:00', { actor_id: ED_A }),
    ]
    const page = await readAccountEditHistory(ED_A)
    if (!page.ok) throw new Error('read failed')
    expect(page.entries.map((e) => e.id)).toEqual([5, 2])
    expect(m.selects.length).toBe(1) // only the account read itself: no row is within 60 s of another
    m.selects = []
    m.history = [row(7, '2026-12-07T10:00:30.000000+00:00', { actor_id: ED_A }), row(6, '2026-12-07T10:00:00.000000+00:00', { actor_id: ED_A })]
    await readAccountEditHistory(ED_A)
    const context = m.selects.slice(1)
    expect(context.length).toBeGreaterThan(0)
    expect(context.every((c) => !c.includes('changes'))).toBe(true)
  })

  // Failure: a live employee whose name is blank is labelled "Deleted employee" and loses the link to their history.
  it('an existing employee with a blank name is "Unnamed employee" (kept, linkable); only a missing record is null', async () => {
    m.history = [row(3, at(30), { employee_id: EMP }), row(2, at(20), { employee_id: EMP2 }), row(1, at(10), { employee_id: GONE })]
    m.employees = [{ id: EMP, full_name: '   ' }, { id: EMP2, full_name: null }]
    const page = await readAccountEditHistory(ED_A)
    if (!page.ok) throw new Error('read failed')
    expect(page.entries.map((e) => e.employeeName)).toEqual(['Unnamed employee', 'Unnamed employee', null])
  })

  // Failure: an HR officer's edits made while acting as someone else are missing from the officer's list (the filter covers only actor_id),
  // or a bookkeeping stamp / another account's edit leaks in.
  it('lists rows where the account is the actor OR the impersonator, never bookkeeping, and names the editor only when it is not the account', async () => {
    m.history = [
      row(5, at(50), { actor_id: ED_C }), // someone else's edit
      row(4, at(40), { actor_id: ED_B, impersonator_id: ED_A }), // the account (officer) acting as ED_B
      row(3, at(30), { actor_id: ED_A, bookkeeping: true }), // system stamp under the account: not listed
      row(2, at(20), { actor_id: ED_A, employee_id: EMP2 }), // the account's own edit
      row(1, at(10), { actor_id: ED_A, impersonator_id: ED_C, employee_id: GONE }), // the account, impersonated by a super admin
    ]
    m.profiles = [
      { id: ED_A, full_name: 'Maria Santos', email: 'maria@example.test', roles: ['admin'], status: 'active' },
      { id: ED_B, full_name: 'Ben Cruz', email: 'ben@example.test', roles: ['guard'], status: 'active' },
      { id: ED_C, full_name: 'Carla Root', email: 'carla@example.test', roles: ['super_admin'], status: 'active' },
    ]
    m.employees = [{ id: EMP2, full_name: 'Ana Reyes' }]
    const page = await readAccountEditHistory(ED_A)
    if (!page.ok) throw new Error('read failed')
    expect(m.accountFilters).toEqual([`actor_id.eq.${ED_A},impersonator_id.eq.${ED_A}`])
    expect(page.entries.map((e) => e.id)).toEqual([4, 2, 1])
    expect(page.entries[0].editor).toContain('signed in as Ben Cruz by Maria Santos')
    expect(page.entries[1].editor).toBeNull()
    expect(page.entries[2].editor).toContain('signed in as Maria Santos by Carla Root')
    // the employee each entry changed; a record that no longer exists has no name (rendered "Deleted employee", no link)
    expect(page.entries.map((e) => e.employeeName)).toEqual([null, 'Ana Reyes', null])
  })

  // Failure: paging the by-account list repeats or skips rows (the keyset is combined with the account filter).
  it('pages with the keyset on top of the account filter, every row once, and refuses a malformed cursor', async () => {
    // one employee each, so grouping never merges them: this test reads rows, not groups
    m.history = [1, 2, 3, 4].map((i) => row(i, at(i * 10), { actor_id: ED_A, employee_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }))
    const seen: number[] = []
    let cursor = null as { changedAt: string; id: number } | null
    for (let i = 0; i < 6; i++) {
      const page = await readAccountEditHistory(ED_A, { limit: 2, cursor })
      if (!page.ok) throw new Error('read failed')
      seen.push(...page.entries.map((e) => e.id))
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(seen).toEqual([4, 3, 2, 1])
    expect(m.accountFilters.length).toBe(2) // both pages carried the account filter next to the keyset
    expect(await loadAccountEditHistory("x'", null)).toHaveProperty('error')
    expect(await loadAccountEditHistory(ED_A, { changedAt: 'x"),id.gt.0', id: 1 })).toHaveProperty('error')
  })

  // Failure: a long chain by one editor (more rows than the first newer-rows read holds) shifts the pairing, so the account list splits
  // a save the employee history shows as ONE entry; 1,104 rows also need the read after the first 1,000-row continuation (a scan that
  // stops there misses the chain's newest row and splits the final pair).
  it.each([104, 1104])('a %i-row chain still pairs rows the way the employee history does', async (total) => {
    // updates 40 s apart, newest first (position 1 = newest): the employee history pairs (1,2) (3,4) ... (total-1,total).
    const base = Date.parse('2026-12-07T12:00:00.000Z')
    const chain = Array.from({ length: total }, (_, i) => row(2000 - i, new Date(base - i * 40_000).toISOString().replace('Z', '+00:00')))
    m.history = chain
    // cursor on position total-2: the page is the final pair only (positions total-1 and total), which is ONE entry
    const cursorRow = chain[total - 3]
    const page = await readAccountEditHistory(ED_A, { limit: 100, cursor: { changedAt: cursorRow.changed_at, id: cursorRow.id } })
    if (!page.ok) throw new Error('read failed')
    expect(page.entries.map((e) => e.id)).toEqual([chain[total - 2].id])
  })
})
