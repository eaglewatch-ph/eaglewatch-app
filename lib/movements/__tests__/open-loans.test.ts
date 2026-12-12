import { describe, expect, it, vi } from 'vitest'

import { buildSafeCancels, countOpenLoansByGuard, loadGuardStatuses, loadOpenLoanRows, loadSafeCancels, openLoanCountFor, type OpenLoanRow } from '../open-loans'

describe('countOpenLoansByGuard', () => {
  it('counts the open loans per guard', () => {
    const m = countOpenLoansByGuard([
      { id: 'l1', guard_id: 'g1' },
      { id: 'l2', guard_id: 'g1' },
      { id: 'l3', guard_id: 'g2' },
      { id: 'l4', guard_id: 'g1' },
    ])
    expect(m.get('g1')).toBe(3)
    expect(m.get('g2')).toBe(1)
    expect(m.get('g3')).toBeUndefined()
  })

  it('counts a loan once even if a paging overlap returned its row twice', () => {
    const m = countOpenLoansByGuard([
      { id: 'l1', guard_id: 'g1' },
      { id: 'l1', guard_id: 'g1' },
      { id: 'l2', guard_id: 'g1' },
    ])
    expect(m.get('g1')).toBe(2)
  })

  it('ignores rows without a guard or a loan id', () => {
    const m = countOpenLoansByGuard([
      { id: 'l1', guard_id: null },
      { id: '', guard_id: 'g1' },
      { id: 'l2', guard_id: 'g2' },
    ] as Array<{ id: string; guard_id: string | null }>)
    expect([...m.entries()]).toEqual([['g2', 1]])
  })

  it('an empty list is an empty map', () => {
    expect(countOpenLoansByGuard([]).size).toBe(0)
  })
})

describe('openLoanCountFor', () => {
  it('reads the count; a guard the read did not list, and a failed read (null), count as 1 (the notice stays off)', () => {
    const m = new Map([['g1', 2]])
    expect(openLoanCountFor(m, 'g1')).toBe(2)
    expect(openLoanCountFor(m, 'g9')).toBe(1)
    expect(openLoanCountFor(null, 'g1')).toBe(1)
  })
})

// ── Task 12: the one-click safe cancel on the page ───────────────────────────────────────────────────────────────────────────────────

const dbLoan = (over: Partial<OpenLoanRow> & { id: string }): OpenLoanRow => ({
  guard_id: 'g1', applied_to_status: true, prior_status: 'on_duty', prior_detachment_id: 'd-home', borrowed_to_detachment_id: 'd-a', ...over,
})
const OLDER = dbLoan({ id: 'm-1' })
const NEWER = dbLoan({ id: 'm-2', prior_status: 'borrowed', prior_detachment_id: 'd-a', borrowed_to_detachment_id: 'd-b' })
const NAMES = new Map([['d-home', 'Home Det'], ['d-a', 'Site A'], ['d-b', 'Site B']])
const AT_B = new Map([['g1', { status: 'borrowed', detachmentId: 'd-b' }]])

describe('buildSafeCancels', () => {
  it('the NEWER loan of a chained pair carries { movementId, atName: the older loan destination, homeName: the older loan prior store }', () => {
    const m = buildSafeCancels([OLDER, NEWER], AT_B, NAMES)
    expect([...m.keys()]).toEqual(['m-2'])
    expect(m.get('m-2')).toEqual({ movementId: 'm-2', atName: 'Site A', homeName: 'Home Det' })
  })

  it('a name that could not be read is null (the confirm text falls back)', () => {
    expect(buildSafeCancels([OLDER, NEWER], AT_B, new Map()).get('m-2')).toEqual({ movementId: 'm-2', atName: null, homeName: null })
  })

  it('no guard state (a failed or empty read) -> no button; a guard that moved -> no button; three loans -> no button', () => {
    expect(buildSafeCancels([OLDER, NEWER], new Map(), NAMES).size).toBe(0)
    expect(buildSafeCancels([OLDER, NEWER], new Map([['g1', { status: 'on_leave', detachmentId: 'd-b' }]]), NAMES).size).toBe(0)
    const third = dbLoan({ id: 'm-3', prior_status: 'borrowed', prior_detachment_id: 'd-b', borrowed_to_detachment_id: 'd-c' })
    expect(buildSafeCancels([OLDER, NEWER, third], new Map([['g1', { status: 'borrowed', detachmentId: 'd-c' }]]), NAMES).size).toBe(0)
  })

  it('two guards each with their own pair are judged separately, and a paging overlap row counts once', () => {
    const o2 = { ...OLDER, id: 'n-1', guard_id: 'g2' }
    const n2 = { ...NEWER, id: 'n-2', guard_id: 'g2' }
    const states = new Map([['g1', { status: 'borrowed', detachmentId: 'd-b' }], ['g2', { status: 'borrowed', detachmentId: 'd-b' }]])
    expect([...buildSafeCancels([OLDER, NEWER, NEWER, o2, n2], states, NAMES).keys()].sort()).toEqual(['m-2', 'n-2'])
  })
})

// A fake client: every table read ends in .range() and returns the rows registered for that table.
function fakeClient(tables: Record<string, unknown[] | { error: true }>) {
  const reads: Array<{ table: string; ins: string[][] }> = []
  return {
    reads,
    from(table: string) {
      const rec = { table, ins: [] as string[][] }
      reads.push(rec)
      const b: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'is', 'order']) b[k] = () => b
      b.in = (_col: string, ids: string[]) => { rec.ins.push(ids); return b }
      b.range = async () => {
        const t = tables[table]
        if (t && !Array.isArray(t)) return { data: null, error: { code: 'XX000', message: 'boom secret' }, status: 500 }
        return { data: t ?? [], error: null, status: 200 }
      }
      return b
    },
  }
}

describe('loadOpenLoanRows', () => {
  it('reads the open loans of the guards (chunked) and returns the rows; no guards -> no read', async () => {
    const c = fakeClient({ guard_movement_reports: [OLDER, NEWER] })
    expect(await loadOpenLoanRows(c, ['g1'])).toEqual([OLDER, NEWER])
    expect(await loadOpenLoanRows(c, [])).toEqual([])
    expect(c.reads).toHaveLength(1)
  })

  it('a failed read is null with a constant log line (no database text)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await loadOpenLoanRows(fakeClient({ guard_movement_reports: { error: true } }), ['g1'])).toBeNull()
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret')
    spy.mockRestore()
  })
})

describe('loadSafeCancels', () => {
  it('reads the guards and detachment names ONLY for guards with exactly two open loans, then builds the map', async () => {
    const solo = dbLoan({ id: 'm-9', guard_id: 'g9' })
    const c = fakeClient({
      guard_movement_reports: [],
      employees: [{ id: 'g1', status: 'borrowed', detachment_id: 'd-b' }],
      detachments: [{ id: 'd-home', name: 'Home Det' }, { id: 'd-a', name: 'Site A' }, { id: 'd-b', name: 'Site B' }],
    })
    const m = await loadSafeCancels(c, [OLDER, NEWER, solo])
    expect(m.get('m-2')).toEqual({ movementId: 'm-2', atName: 'Site A', homeName: 'Home Det' })
    expect(c.reads.find((r) => r.table === 'employees')?.ins).toEqual([['g1']])
  })

  it('no pairs -> no extra reads; a failed guard read -> an empty map (the notice stays, the button stays off)', async () => {
    const c = fakeClient({})
    expect((await loadSafeCancels(c, [OLDER])).size).toBe(0)
    expect(c.reads).toHaveLength(0)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bad = fakeClient({ employees: { error: true } })
    expect((await loadSafeCancels(bad, [OLDER, NEWER])).size).toBe(0)
    spy.mockRestore()
  })
})

describe('loadGuardStatuses', () => {
  it('maps each guard to its current status; no guards -> no read', async () => {
    const c = fakeClient({ employees: [{ id: 'g1', status: 'on_vacation_leave', detachment_id: 'd-b' }, { id: 'g2', status: null, detachment_id: null }] })
    expect(await loadGuardStatuses(c, ['g1', 'g2'])).toEqual(new Map([['g1', 'on_vacation_leave'], ['g2', null]]))
    expect(await loadGuardStatuses(c, [])).toEqual(new Map())
    expect(c.reads).toHaveLength(1)
  })

  it('a failed read is an empty map with a constant log line (no database text)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await loadGuardStatuses(fakeClient({ employees: { error: true } }), ['g1'])).size).toBe(0)
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret')
    spy.mockRestore()
  })
})
