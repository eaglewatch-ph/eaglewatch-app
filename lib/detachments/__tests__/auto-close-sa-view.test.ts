import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  buildSaEndedStoreRows,
  classifyEndedStores,
  holdReasonText,
  loadEndedStores,
  loadManpowerListedIds,
  nextAutoCloseRun,
  type AutoCloseHeld,
  type EndedStoreInput,
} from '../auto-close'
import type { AutoCloseSetting } from '../auto-close-settings'

const TODAY = '2026-11-10'
// 2026-11-10 12:00 PHT
const NOON_NOV10 = Date.parse('2026-11-10T04:00:00Z')

const ON: AutoCloseSetting = { ok: true, enabled: true }
const OFF: AutoCloseSetting = { ok: true, enabled: false }
const UNREADABLE: AutoCloseSetting = { ok: false, reason: 'unreadable' }
const INVALID: AutoCloseSetting = { ok: false, reason: 'invalid' }

function input(over: Partial<EndedStoreInput> = {}): EndedStoreInput {
  return {
    id: 's1', name: 'Store One', status: 'operational', isMainOffice: false, startDate: '2025-01-01', batchId: 'b1',
    lastEnd: '2026-10-25', hasLiveSubs: false, postedGuardCount: 0, onLoanCount: 0, onLoanLegacyCount: 0, disputedCount: 0,
    incomingCount: 0, keepOpenRequested: false, keepOpenBy: null, keepOpenOn: null, reactivatedOn: null, createdOn: null,
    ...over,
  }
}
const textOf = (over: Partial<EndedStoreInput>, setting: AutoCloseSetting = ON, now = NOON_NOV10, today = TODAY) =>
  buildSaEndedStoreRows(classifyEndedStores([input(over)], today), setting, now)[0].text

describe('AutoCloseHeld.secondary', () => {
  it('a store in grace carries the first hold that would apply after the waiting period', () => {
    const held = (over: Partial<EndedStoreInput>) => classifyEndedStores([input({ lastEnd: '2026-11-09', ...over })], TODAY).held[0]
    expect(held({})).toMatchObject({ reason: 'grace', secondary: null })
    expect(held({ postedGuardCount: 2 })).toMatchObject({ reason: 'grace', secondary: 'guards_posted' })
    // order: guards before starts_after
    expect(held({ postedGuardCount: 1, startDate: '2026-11-10' })).toMatchObject({ secondary: 'guards_posted' })
    expect(held({ startDate: '2026-11-10' })).toMatchObject({ secondary: 'starts_after' })
  })
  it('a kept-open store tells the SA "kept open by an admin on <date>" with no name', () => {
    const t = textOf({ keepOpenRequested: true, keepOpenBy: 'Ana Admin', keepOpenOn: '2026-10-20' })
    expect(t).toBe('Manhours ended Oct 25, 2026 · kept open by an admin on Oct 20, 2026 · an admin will review it')
    expect(t).not.toMatch(/Ana/)
  })
  it('is null for every non-grace hold', () => {
    const r = classifyEndedStores([input({ postedGuardCount: 2 })], TODAY)
    expect(r.held[0]).toMatchObject({ reason: 'guards_posted', secondary: null })
  })
})

describe('nextAutoCloseRun (cron 02:30 PHT = 18:30 UTC)', () => {
  it('before 02:30 PHT the next run is the same PHT date', () => {
    expect(nextAutoCloseRun(Date.parse('2026-11-11T17:59:00Z'))).toBe('2026-11-12') // 01:59 PHT Nov 12
    expect(nextAutoCloseRun(Date.parse('2026-11-11T16:00:00Z'))).toBe('2026-11-12') // 00:00 PHT Nov 12
  })
  it('from 02:30 PHT on it is the next PHT date', () => {
    expect(nextAutoCloseRun(Date.parse('2026-11-11T18:30:00Z'))).toBe('2026-11-13') // 02:30:00 PHT: the run has started
    expect(nextAutoCloseRun(Date.parse('2026-11-11T18:31:00Z'))).toBe('2026-11-13') // 02:31 PHT Nov 12
    expect(nextAutoCloseRun(Date.parse('2026-11-11T10:00:00Z'))).toBe('2026-11-12') // 18:00 PHT Nov 11
    expect(nextAutoCloseRun(Date.parse('2026-12-31T18:45:00Z'))).toBe('2027-01-02') // 02:45 PHT Jan 1 -> Jan 2
  })
})

describe('SA wording', () => {
  it('grace, nothing else would hold: eligible from lastEnd + 3 days', () => {
    expect(textOf({ lastEnd: '2026-11-08' })).toBe('Manhours ended Nov 8, 2026 · eligible for automatic closing from Nov 11, 2026')
  })
  it('grace + posted guards shows the secondary reason and does not promise to close', () => {
    const t = textOf({ lastEnd: '2026-11-08', postedGuardCount: 2 })
    expect(t).toBe('Manhours ended Nov 8, 2026 · waiting period ends Nov 11, 2026, then 2 guards still posted')
    expect(t).not.toMatch(/eligible|closes/)
  })
  it('grace never mentions a payroll period: there is no period hold any more (PR 2b)', () => {
    expect(textOf({ lastEnd: '2026-11-08' })).not.toMatch(/payroll/)
  })
  it('close-ready: eligible now with the next real run', () => {
    expect(textOf({})).toBe('Manhours ended Oct 25, 2026 · eligible now; next automatic run Nov 11, 2026 02:30 PHT')
  })
  it('close-ready at 01:59 PHT says today, at 02:31 PHT says tomorrow', () => {
    const before = Date.parse('2026-11-09T17:59:00Z') // 01:59 PHT Nov 10
    const after = Date.parse('2026-11-09T18:31:00Z') // 02:31 PHT Nov 10
    expect(textOf({}, ON, before)).toContain('next automatic run Nov 10, 2026 02:30 PHT')
    expect(textOf({}, ON, after)).toContain('next automatic run Nov 11, 2026 02:30 PHT')
  })
  it('the day a store leaves grace it flips from "eligible from" to "eligible now"', () => {
    const lastEnd = '2026-11-07'
    expect(textOf({ lastEnd }, ON, NOON_NOV10, '2026-11-09')).toContain('eligible for automatic closing from Nov 10, 2026')
    expect(textOf({ lastEnd }, ON, NOON_NOV10, '2026-11-10')).toContain('eligible now')
  })
  it('held: the hold sentence in SA wording plus "an admin will review it"', () => {
    expect(textOf({ postedGuardCount: 3 })).toBe('Manhours ended Oct 25, 2026 · 3 guards still posted · an admin will review it')
    expect(textOf({ isMainOffice: true })).toBe('Manhours ended Oct 25, 2026 · it is a main office, which is never closed automatically · an admin will review it')
  })
  it('SA audience drops the "check the movement before closing" steer; admin wording is unchanged', () => {
    const held: Pick<AutoCloseHeld, 'lastEnd' | 'reason' | 'detail'> = {
      lastEnd: '2026-10-25', reason: 'guard_on_loan',
      detail: { postedGuardCount: 0, onLoanCount: 1, onLoanLegacyCount: 1, disputedCount: 0, incomingCount: 0, startDate: null, statusChangedOn: null },
    }
    expect(holdReasonText(held)).toContain('check the movement before closing')
    expect(holdReasonText(held, { audience: 'sa' })).toBe("Manhours ended Oct 25, 2026 · an old loan record still names this store as the guard's home store")
  })

  describe('kill switch states apply to every state', () => {
    const cases: Array<[string, Partial<EndedStoreInput>]> = [
      ['grace', { lastEnd: '2026-11-08' }],
      ['grace + secondary', { lastEnd: '2026-11-08', postedGuardCount: 1 }],
      ['close-ready', {}],
      ['held', { postedGuardCount: 1 }],
    ]
    it.each(cases)('disabled: %s appends "switched off" and no next-run promise', (_n, over) => {
      const t = textOf(over, OFF)
      expect(t.endsWith(' · automatic closing is switched off')).toBe(true)
      expect(t).not.toMatch(/next automatic run/)
    })
    it.each(cases)('unreadable / invalid: %s says it could not be checked and gives no date promise', (_n, over) => {
      for (const setting of [UNREADABLE, INVALID]) {
        const t = textOf(over, setting)
        expect(t.endsWith(' · automatic closing status could not be checked')).toBe(true)
        expect(t).not.toMatch(/next automatic run|eligible|waiting period ends/)
      }
    })
    it('enabled adds no suffix', () => {
      for (const [, over] of cases) expect(textOf(over, ON)).not.toMatch(/switched off|could not be checked/)
    })
  })

  it('rows are sorted by name and carry only {id, name, lastEnd, text}', () => {
    const rows = buildSaEndedStoreRows(
      classifyEndedStores([input({ id: 'b', name: 'Zed' }), input({ id: 'a', name: 'Alpha', postedGuardCount: 1 })], TODAY), ON, NOON_NOV10)
    expect(rows.map((r) => r.name)).toEqual(['Alpha', 'Zed'])
    expect(Object.keys(rows[0]).sort()).toEqual(['id', 'lastEnd', 'name', 'text'])
  })
})

// ── reader scope ──────────────────────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>
const get = (row: Row, col: string): unknown => col.split('.').reduce<unknown>((o, k) => (o == null ? o : (o as Row)[k]), row)

/** Evaluates the filters it is given and logs every table read (and each .in on idof_entries.detachment_id). */
function fakeSb(tables: Record<string, Row[]>, log: { from: string[]; idofScopes: string[][] }): SupabaseClient {
  return {
    from: (table: string) => {
      log.from.push(table)
      const preds: Array<(r: Row) => boolean> = []
      let range: [number, number] | null = null
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.order = () => b
      b.eq = (c: string, v: unknown) => { preds.push((r) => get(r, c) === v); return b }
      b.neq = (c: string, v: unknown) => { preds.push((r) => get(r, c) !== v); return b }
      b.in = (c: string, vs: unknown[]) => {
        if (vs.length > 50) throw new Error(`.in() with ${vs.length} ids`)
        if (table === 'idof_entries' && c === 'detachment_id') log.idofScopes.push(vs as string[])
        preds.push((r) => vs.includes(get(r, c)))
        return b
      }
      b.is = (c: string, v: unknown) => { preds.push((r) => (get(r, c) ?? null) === v); return b }
      b.not = (c: string, op: string, v: string) => {
        if (op === 'is' && v === null) { preds.push((r) => get(r, c) != null); return b }
        const list = v.slice(1, -1).split(',')
        preds.push((r) => get(r, c) != null && !list.includes(String(get(r, c))))
        return b
      }
      b.or = (expr: string) => {
        const m = /^(\w+)\.is\.null,\1\.not\.in\.\((.*)\)$/.exec(expr)
        if (!m) throw new Error(`unsupported or filter: ${expr}`)
        const list = m[2].split(',')
        preds.push((r) => get(r, m[1]) == null || !list.includes(String(get(r, m[1]))))
        return b
      }
      b.range = (from: number, to: number) => { range = [from, to]; return b }
      b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        let rows = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)))
        if (range) rows = rows.slice(range[0], range[1] + 1)
        return Promise.resolve({ data: rows, error: null, status: 200 }).then(resolve, reject)
      }
      return b
    },
  } as unknown as SupabaseClient
}

const det = (id: string, over: Row = {}): Row => ({
  id, name: `Store ${id}`, status: 'operational', is_main_office: false, start_date: '2025-01-01', batch_id: 'b1', parent_detachment_id: null, ...over,
})
let n = 0
const idof = (detachment_id: string, end_date: string | null): Row => ({
  id: `i${++n}`, detachment_id, end_date, detachments: { status: 'operational' },
})
const world = (ids: string[], extra: Record<string, Row[]> = {}) => ({
  idof_entries: ids.map((id) => idof(id, '2026-10-25')),
  detachments: ids.map((id) => det(id)),
  employees: [], detachment_status_history: [], guard_requests: [], guard_movement_reports: [],
  ...extra,
})
const newLog = () => ({ from: [] as string[], idofScopes: [] as string[][] })

describe('loadEndedStores — detachmentIds scope', () => {
  it('reads and returns only the stores in the list; outside stores are never scanned', async () => {
    const log = newLog()
    const r = await loadEndedStores(fakeSb(world(['s1', 's2', 's3']), log), TODAY, { detachmentIds: ['s1', 's3'] })
    expect(r.close.map((c) => c.id).sort()).toEqual(['s1', 's3'])
    expect(log.idofScopes.flat().sort()).toEqual(['s1', 's3'])
  })

  it('an empty list answers empty with no query at all', async () => {
    const log = newLog()
    expect(await loadEndedStores(fakeSb(world(['s1']), log), TODAY, { detachmentIds: [] })).toEqual({ close: [], held: [] })
    expect(log.from).toEqual([])
  })

  it('chunks a long list at 50 ids per .in() (the fake throws on more)', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `c${i}`)
    const log = newLog()
    const r = await loadEndedStores(fakeSb(world(ids), log), TODAY, { detachmentIds: ids })
    expect(r.close).toHaveLength(120)
    expect(log.idofScopes.map((c) => c.length).sort((a, b) => a - b)).toEqual([20, 50, 50])
  })

  it('omitting the option keeps the unscoped scan (nightly job)', async () => {
    const log = newLog()
    const r = await loadEndedStores(fakeSb(world(['s1', 's2']), log), TODAY)
    expect(r.close).toHaveLength(2)
    expect(log.idofScopes).toEqual([])
  })

  it('an id in the list that has no ended lines is simply absent; no person name reaches any text', async () => {
    const t = world(['s1', 's2'], {
      employees: [{ id: 'e1', detachment_id: 's2', status: 'active', full_name: 'Juan Dela Cruz' }],
      idof_entries: [idof('s1', '2026-10-25'), idof('s2', '2026-10-25'), idof('s2', null)],
    })
    const log = newLog()
    const r = await loadEndedStores(fakeSb(t, log), TODAY, { detachmentIds: ['s1', 's2'] })
    expect(r.close.map((c) => c.id)).toEqual(['s1'])

    const t2 = world(['s1'], { employees: [{ id: 'e1', detachment_id: 's1', status: 'active', full_name: 'Juan Dela Cruz' }] })
    const held = await loadEndedStores(fakeSb(t2, newLog()), TODAY, { detachmentIds: ['s1'] })
    const rows = buildSaEndedStoreRows(held, ON, NOON_NOV10)
    expect(rows[0].text).toBe('Manhours ended Oct 25, 2026 · 1 guard still posted · an admin will review it')
    expect(JSON.stringify(rows)).not.toMatch(/Juan|Dela Cruz/)
  })
})

// ── Manpower-page link: the same predicate the Manpower pages use (hasLiveRequirement, week of today) ──

const ZERO_COUNTS = Object.fromEntries(
  ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((d) => [[`${d}_ds_count`, 0], [`${d}_ns_count`, 0]]),
)
const line = (detachment_id: string, request_type: 'increase' | 'decrease', start_date: string, end_date: string | null, counts: Row = {}): Row => ({
  id: `m${++n}`, detachment_id, request_type, post_type: 'permanent', start_date, end_date, ...ZERO_COUNTS, ...counts,
})
const ALL_DAYS_DS = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [`${d}_ds_count`, 1]))
const NO_SUNDAY_DS = { ...ALL_DAYS_DS, sun_ds_count: 0 }

describe('loadManpowerListedIds: only stores the Manpower page would list', () => {
  const listed = (rows: Row[], ids: string[], log = newLog()) => loadManpowerListedIds(fakeSb({ idof_entries: rows }, log), ids, TODAY)

  it('normal case: the last line had posts on its last day, inside this week (Tue Nov 10 -> week Sun Nov 8) -> listed', async () => {
    expect([...(await listed([line('s1', 'increase', '2026-01-01', '2026-11-09', ALL_DAYS_DS)], ['s1']))]).toEqual(['s1'])
  })

  it('increase Jan 1-Nov 9 netted to zero by a decrease Nov 1-Nov 9 -> not listed (the dead link of sequence 1)', async () => {
    const rows = [line('s1', 'increase', '2026-01-01', '2026-11-09', ALL_DAYS_DS), line('s1', 'decrease', '2026-11-01', '2026-11-09', ALL_DAYS_DS)]
    expect((await listed(rows, ['s1'])).size).toBe(0)
  })

  it('no Sunday posts and the last line ended Sun Nov 8 -> not listed (sequence 2)', async () => {
    expect((await listed([line('s1', 'increase', '2026-01-01', '2026-11-08', NO_SUNDAY_DS)], ['s1'])).size).toBe(0)
  })

  it('a line that ended before this week -> not listed; stores are decided independently', async () => {
    const rows = [
      line('s1', 'increase', '2026-01-01', '2026-11-07', ALL_DAYS_DS),
      line('s2', 'increase', '2026-01-01', '2026-11-09', ALL_DAYS_DS),
      line('s3', 'increase', '2026-01-01', '2026-11-09', ALL_DAYS_DS), // not asked for
    ]
    expect([...(await listed(rows, ['s1', 's2']))]).toEqual(['s2'])
  })

  // Catches: the SA card dropping a link to a store the Manpower page now lists (an active saved-count store, no IDOF rows).
  it('lists an active saved-count store (no IDOF rows) and not a terminated one', async () => {
    const sb = fakeSb({
      idof_entries: [],
      detachments: [
        { id: 's1', ds_count: 1, ns_count: 0, status: 'operational' },
        { id: 's2', ds_count: 1, ns_count: 0, status: 'terminated' },
        { id: 's3', ds_count: 0, ns_count: 0, status: 'operational' },
      ],
    }, newLog())
    expect([...(await loadManpowerListedIds(sb, ['s1', 's2', 's3'], TODAY))]).toEqual(['s1'])
  })

  it('empty list: no query; a long list is chunked at 50 ids per .in()', async () => {
    const log = newLog()
    expect((await listed([], [], log)).size).toBe(0)
    expect(log.from).toEqual([])
    const ids = Array.from({ length: 120 }, (_, i) => `c${i}`)
    expect((await listed(ids.map((id) => line(id, 'increase', '2026-01-01', '2026-11-09', ALL_DAYS_DS)), ids)).size).toBe(120)
  })

  it('a failed read throws a constant message (no partial answer)', async () => {
    const sb = { from: () => { const b: Record<string, unknown> = {}; for (const k of ['select', 'in', 'order', 'range']) b[k] = () => b; b.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'secret detail' }, status: 500 }).then(r); return b } } as unknown as SupabaseClient
    await expect(loadManpowerListedIds(sb, ['s1'], TODAY)).rejects.toThrow('Manpower link read failed')
  })
})
