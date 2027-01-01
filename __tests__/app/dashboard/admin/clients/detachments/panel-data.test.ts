import { describe, it, expect, vi } from 'vitest'

// The loader-level tests below drive loadDetachmentPanel with a fake client; its pool / on-duty / contact readers are stubbed.
const h = vi.hoisted(() => ({ entry: null as unknown, site: null as unknown }))
// The site row (with its phone) is read with the server's client.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) b[m] = () => b
      b.maybeSingle = async () => ({ data: h.site, error: null })
      return b
    },
  }),
}))
vi.mock('@/lib/detachments/coverage', async (orig) => ({
  ...(await orig<typeof import('@/lib/detachments/coverage')>()),
  getCoverageForDetachments: async (_s: unknown, ids: string[]) => new Map([[ids[0], h.entry]]),
}))
vi.mock('@/lib/staffing/on-duty-loaders', () => ({ loadMainOfficeId: async () => null, loadOverdueGuardIds: async () => new Set<string>() }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))

import { loadDetachmentPanel } from '@/app/dashboard/admin/clients/detachments/panel-data-core'
import { coverageHealth } from '@/lib/detachments/coverage'
import {
  bucketsFromStatuses,
  panelPoolFrom,
  headcountCardPropsFrom,
  contactLookupIds,
  supervisorContactsFromRows,
} from '@/app/dashboard/admin/clients/detachments/panel-data-helpers'
import type { CoverageEntry } from '@/lib/detachments/coverage'
import type { PoolAtom } from '@/lib/demand/pool-inputs'

const NONE = { overdueIds: new Set<string>(), mainOfficeId: null as string | null }
let seq = 0
const row = (status: string, employee_type = 'guard', detachment_id: string | null = 'D1', id?: string) =>
  ({ id: id ?? `e${++seq}`, status, employee_type, detachment_id })

describe('bucketsFromStatuses', () => {
  it('counts on_duty and borrowed as on_duty', () => {
    const rows = [row('on_duty'), row('borrowed'), row('on_vacation_leave')]
    expect(bucketsFromStatuses(rows, NONE).on_duty).toBe(2)
  })

  it('IAO is incoming, not on duty (D4)', () => {
    const rows = [row('on_duty'), row('issued_assignment_order'), row('issued_assignment_order', 'supervisor')]
    expect(bucketsFromStatuses(rows, NONE)).toMatchObject({ on_duty: 1, incoming: 2 })
  })

  it('SA at a client detachment is not on duty; at the main office it is', () => {
    const rows = [row('on_duty', 'sa', 'D1'), row('on_duty', 'sa', 'OFFICE')]
    expect(bucketsFromStatuses(rows, { overdueIds: new Set(), mainOfficeId: 'OFFICE' }).on_duty).toBe(1)
    // with no main office set an SA counts nowhere
    expect(bucketsFromStatuses(rows, NONE).on_duty).toBe(0)
  })

  it('office staff never count as on duty or incoming', () => {
    const rows = [row('on_duty', 'office'), row('issued_assignment_order', 'office')]
    expect(bucketsFromStatuses(rows, { overdueIds: new Set(), mainOfficeId: 'D1' })).toMatchObject({ on_duty: 0, incoming: 0 })
  })

  it('an overdue guard flips to not-on-duty (effective status awol_unverified)', () => {
    const rows = [row('on_duty', 'guard', 'D1', 'g-overdue'), row('on_duty', 'guard', 'D1', 'g-ok')]
    expect(bucketsFromStatuses(rows, { overdueIds: new Set(['g-overdue']), mainOfficeId: null }).on_duty).toBe(1)
  })

  it('an overdue on_duty guard leaves On duty and counts as AWOL (the roster shows awol_unverified)', () => {
    const rows = [row('on_duty', 'guard', 'D1', 'g-overdue'), row('borrowed', 'guard', 'D1', 'g-overdue-2'), row('on_duty', 'guard', 'D1', 'g-ok')]
    expect(bucketsFromStatuses(rows, { overdueIds: new Set(['g-overdue', 'g-overdue-2']), mainOfficeId: null }))
      .toEqual({ on_duty: 1, incoming: 0, leave: 0, awol: 2 })
  })

  it('an overdue guard counts once: not on duty, not on leave, only AWOL', () => {
    const rows = [row('on_vacation_leave', 'guard', 'D1', 'g-late')]
    expect(bucketsFromStatuses(rows, { overdueIds: new Set(['g-late']), mainOfficeId: null }))
      .toEqual({ on_duty: 0, incoming: 0, leave: 0, awol: 1 })
  })

  it('counts leave statuses correctly', () => {
    const rows = [
      'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
      'on_paternity_leave', 'on_201_completion_leave', 'on_training_leave', 'on_educational_leave',
    ].map((s) => row(s))
    expect(bucketsFromStatuses(rows, NONE).leave).toBe(8)
  })

  it('counts awol and disciplinary statuses', () => {
    const rows = ['awol_unverified', 'awol_confirmed', 'awol_notice_sent', 'under_investigation', 'suspended'].map((s) => row(s))
    expect(bucketsFromStatuses(rows, NONE).awol).toBe(5)
  })

  it('returns zeros for an empty list', () => {
    expect(bucketsFromStatuses([], NONE)).toEqual({ on_duty: 0, incoming: 0, leave: 0, awol: 0 })
  })

  it('ignores unrecognised statuses (reserve, floating, etc.)', () => {
    const r = bucketsFromStatuses([row('reserve'), row('floating')], NONE)
    expect(r.on_duty + r.incoming + r.leave + r.awol).toBe(0)
  })
})

const atom = (over: Partial<PoolAtom> = {}): PoolAtom => ({
  mainId: 'M', memberIds: ['M', 'S'], relieverRatio: '5:1', k: 5,
  regDs: 4, regNs: 3, augDs: 1, augNs: 0,
  weekPeakDs: 4, weekPeakNs: 3, weekRedDs: 0, weekRedNs: 0, weekRed: 0, todayRedDs: 0, todayRedNs: 0,
  onDuty: 9, incoming: 2, ...over,
})

const figures = (a: PoolAtom) => ({ authorized: a.regDs + a.regNs + a.augDs + a.augNs, onDuty: a.onDuty, incoming: a.incoming, atom: a })

describe('panelPoolFrom', () => {
  it('own entry: the pool figures, the sub count and the per-shift split', () => {
    const e: CoverageEntry = { kind: 'own', detachmentId: 'M', mainId: 'M', memberIds: ['M', 'S'], subIds: ['S'], ...figures(atom()) }
    expect(panelPoolFrom(e)).toEqual({
      kind: 'own', mainId: 'M', subCount: 1, authorized: 8, onDuty: 9, incoming: 2,
      regDs: 4, regNs: 3, augDs: 1, augNs: 0,
    })
  })

  it('own entry with no subs reports subCount 0', () => {
    const e: CoverageEntry = { kind: 'own', detachmentId: 'M', mainId: 'M', memberIds: ['M'], subIds: [], ...figures(atom({ memberIds: ['M'] })) }
    expect(panelPoolFrom(e)).toMatchObject({ kind: 'own', subCount: 0 })
  })

  it('pooled entry: only the main id and name — never the pool numbers', () => {
    const e: CoverageEntry = {
      kind: 'pooled', detachmentId: 'S', mainId: 'M', mainName: 'Main Store',
      own: { authorized: 2, onDuty: 1, incoming: 0 }, pool: figures(atom()),
    }
    const p = panelPoolFrom(e)
    expect(p).toEqual({ kind: 'pooled', mainId: 'M', mainName: 'Main Store' })
  })

  it('throws on an own entry read without relievers (no atom): a silent zero would hide the pool', () => {
    const e: CoverageEntry = { kind: 'own', detachmentId: 'M', mainId: 'M', memberIds: ['M'], subIds: [], authorized: 1, onDuty: 1, incoming: 0 }
    expect(() => panelPoolFrom(e)).toThrow()
  })
})

describe('headcountCardPropsFrom', () => {
  const idof = { ds: 2, ns: 1, dsAug: 0, nsAug: 0, validUntil: '2026-12-01' }
  const counts = { on_duty: 3, incoming: 1, leave: 0, awol: 0 }

  it('main with subs: the pool numbers and the "Pool: main + N sub" label', () => {
    const pool = { kind: 'own' as const, mainId: 'M', subCount: 2, authorized: 8, onDuty: 9, incoming: 2, regDs: 4, regNs: 3, augDs: 1, augNs: 0 }
    expect(headcountCardPropsFrom({ idof, rosterCounts: counts, pool, name: 'Main Store' })).toEqual({
      idof: { ds: 4, ns: 3, dsAug: 1, nsAug: 0, validUntil: '2026-12-01' },
      onDutyCount: 9, incoming: 2, pooledWith: null, poolLabel: 'Pool: Main Store + 2 sub',
    })
  })

  it('main with subs and no own IDOF: still the pool numbers (validUntil null)', () => {
    const pool = { kind: 'own' as const, mainId: 'M', subCount: 1, authorized: 2, onDuty: 1, incoming: 0, regDs: 1, regNs: 1, augDs: 0, augNs: 0 }
    expect(headcountCardPropsFrom({ idof: null, rosterCounts: counts, pool, name: 'M' }).idof).toEqual({ ds: 1, ns: 1, dsAug: 0, nsAug: 0, validUntil: null })
  })

  it('an unpooled detachment keeps its own figures and no label', () => {
    const pool = { kind: 'own' as const, mainId: 'D', subCount: 0, authorized: 3, onDuty: 3, incoming: 1, regDs: 2, regNs: 1, augDs: 0, augNs: 0 }
    expect(headcountCardPropsFrom({ idof, rosterCounts: counts, pool, name: 'D' })).toEqual({
      idof, onDutyCount: 3, incoming: 1, pooledWith: null, poolLabel: null,
    })
  })

  it('a sub shows its own posts and "pooled with <main>"', () => {
    const pool = { kind: 'pooled' as const, mainId: 'M', mainName: 'Main Store' }
    expect(headcountCardPropsFrom({ idof, rosterCounts: counts, pool, name: 'Sub' })).toEqual({
      idof, onDutyCount: 3, incoming: 1, pooledWith: 'Main Store', poolLabel: null,
    })
  })
})

describe('supervisorContactsFromRows', () => {
  const out = (s: string | null) => s === 'resigned'
  const row = (id: string | null, full_name: string | null, position = 'Detachment Commander', shift: string | null = null, status: string | null = 'on_duty') =>
    ({ position, shift, employees: { id, full_name, status } })

  it('splits commanders (by name) from everyone else', () => {
    const r = supervisorContactsFromRows([row('b', 'Zamora, P'), row('s', 'Santos, R', 'Supervisor', 'DS'), row('a', 'Abad, J')], out)
    expect(r.commanders).toEqual([{ id: 'a', name: 'Abad, J' }, { id: 'b', name: 'Zamora, P' }])
    expect(r.others).toEqual([{ id: 's', name: 'Santos, R', position: 'Supervisor', shift: 'DS' }])
  })

  it('orders the others by command rank, then day before night, then name', () => {
    const r = supervisorContactsFromRows([
      row('sa', 'Cruz, A', 'Security Assistant'),
      row('n', 'Abad, N', 'Supervisor', 'NS'),
      row('d2', 'Diaz, B', 'Supervisor', 'DS'),
      row('d1', 'Bautista, C', 'Supervisor', 'DS'),
      row('adc', 'Yap, D', 'Assistant Detachment Commander', 'DS'),
      row('x', 'Lim, E', 'Some New Role'),
    ], out)
    expect(r.others.map((o) => o.id)).toEqual(['adc', 'd1', 'd2', 'n', 'sa', 'x'])
  })

  it('drops permanent-out people and rows with no employee embed', () => {
    const r = supervisorContactsFromRows([
      row('a', 'Abad, J', 'Detachment Commander', null, 'resigned'),
      { position: 'Supervisor', shift: null, employees: null },
      row(null, 'X'),
    ], out)
    expect(r).toEqual({ commanders: [], others: [] })
  })

  it('collapses duplicate rows for the same person + position and blanks a missing name to —', () => {
    const r = supervisorContactsFromRows([row('a', '  '), row('a', 'Abad, J'), row('a', 'Abad, J', 'Supervisor', 'DS')], out)
    expect(r.commanders).toEqual([{ id: 'a', name: '—' }])
    expect(r.others).toHaveLength(1)
  })
})

describe('contactLookupIds', () => {
  const sup = { commanders: [{ id: 'dc' }], others: [{ id: 's1' }, { id: 'dc' }] }
  it('reads only the commander numbers for a viewer without HR access', () => {
    expect(contactLookupIds(sup, false)).toEqual(['dc'])
  })
  it('reads everyone (deduplicated) for an HR viewer', () => {
    expect(contactLookupIds(sup, true)).toEqual(['dc', 's1'])
  })
})

// ── loadDetachmentPanel: the drawer follows the per-store rule (CLAUDE.md invariant #3) ──
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const permanentLine = Object.fromEntries([
  ['id', 'p1'], ['detachment_id', 'D1'], ['post_type', 'permanent'], ['request_type', 'increase'], ['start_date', '2020-01-01'], ['end_date', '2020-02-01'],
  ...DAYS.flatMap((d) => [[`${d}_ds_count`, 1], [`${d}_ns_count`, 0]]),
])
// idof_entries is read twice: today's lines (awaited) and the date-free permanent coverage read (paged with .range()).
function fakePanelClient(store: Record<string, unknown>, opts: { todayLines?: unknown[]; permanentLines?: unknown[] } = {}) {
  h.site = store
  return {
    from(table: string) {
      if (table === 'detachments') throw new Error('unexpected read of detachments on the login client')
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'not', 'lte', 'or', 'order', 'limit', 'is']) b[m] = () => b
      const rows = (): unknown[] => (table === 'idof_entries' ? opts.todayLines ?? [] : [])
      b.range = async () => ({ data: table === 'idof_entries' ? opts.permanentLines ?? [] : [], error: null })
      b.maybeSingle = async () => ({ data: null, error: null })
      b.then = (res: (v: unknown) => unknown) => res({ data: rows(), count: 0, error: null })
      return b
    },
  }
}
const ownEntry = (authorized: number, regDs: number, regNs: number) => ({
  kind: 'own', detachmentId: 'D1', mainId: 'D1', memberIds: ['D1'], subIds: [], authorized, onDuty: 0, incoming: 0,
  atom: { regDs, regNs, augDs: 0, augNs: 0 },
})

describe('loadDetachmentPanel: saved-count stores', () => {
  // Catches (#2336): the drawer reading "No IDOF on file" / 0 for a store whose pin (saved total) shows a requirement.
  it("a saved-count store's drawer card shows saved ds/ns with the saved-count note and its health equals the pin's", async () => {
    h.entry = ownEntry(3, 2, 1)
    const out = await loadDetachmentPanel(fakePanelClient({ ds_count: 2, ns_count: 1, status: 'operational', start_date: null, contact_number: null }), 'D1', '2026-06-08', false)
    expect(out?.data.idof).toMatchObject({ ds: 2, ns: 1, dsAug: 0, nsAug: 0, savedCount: true })
    const i = out!.data.idof!
    expect(coverageHealth(i.ds + i.dsAug + i.ns + i.nsAug, 0)).toEqual(coverageHealth(3, 0))
  })

  // Catches: a store whose only permanent IDOF ENDED (absent from today's read) showing its stale saved count as a post.
  it('a store whose only permanent IDOF ENDED shows no saved-count figure (loader level)', async () => {
    h.entry = ownEntry(0, 0, 0)
    const out = await loadDetachmentPanel(
      fakePanelClient({ ds_count: 3, ns_count: 0, status: 'operational', start_date: null, contact_number: null }, { permanentLines: [permanentLine] }),
      'D1', '2026-06-08', false,
    )
    expect(out?.data.idof).toBeNull()
  })
})
