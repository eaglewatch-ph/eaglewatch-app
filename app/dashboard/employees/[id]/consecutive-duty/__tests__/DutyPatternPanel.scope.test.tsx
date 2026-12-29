import type { ReactElement } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Row-scoped RLS: the panel's day rows come from the SESSION client (only the viewer's own sites). Two server-only
// all-site calculations keep reading every site through the ADMIN client, and only their RESULT reaches the page:
//   - the streak RPC (counts include days worked elsewhere; used only to tint rows that are rendered),
//   - the leave-window closure (a leave closes at the guard's first duty day, which may be at another site).
// Nothing of another site (a date, a time, a detachment) may appear in the props handed to the client component.

type Tables = Record<string, unknown[]>
const state = vi.hoisted(() => ({
  session: null as unknown,
  admin: null as unknown,
  sessionReads: [] as string[],
  adminReads: [] as string[],
  adminRpcArgs: [] as unknown[],
}))

function client(tables: Tables, reads: string[], rpcRows: unknown[] = [], rpcArgs: unknown[] = []) {
  return {
    from: (table: string) => {
      reads.push(table)
      const res = { data: tables[table] ?? [], error: null, status: 200 }
      const chain: Record<string, unknown> = {}
      for (const m of ['eq', 'in', 'is', 'order']) chain[m] = () => chain
      // The site embed comes back only when the read asks for it.
      chain.select = (columns: string) => {
        if (!columns.includes('dtr_filing_start_date')) res.data = res.data.map((r) => ({ ...(r as object), detachments: undefined }))
        return chain
      }
      // Date bounds are honoured (on rows that have the column), so a read clipped to the window really is clipped.
      const bound = (keep: (value: string, limit: string) => boolean) => (col: string, limit: string) => {
        res.data = (res.data as Array<Record<string, string>>).filter((r) => r[col] === undefined || keep(r[col]!, limit))
        return chain
      }
      chain.gte = bound((value, limit) => value >= limit)
      chain.lte = bound((value, limit) => value <= limit)
      chain.range = async () => res
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(res).then(ok)
      return chain
    },
    rpc: async (_fn: string, args: unknown) => { rpcArgs.push(args); return { data: rpcRows, error: null } },
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => state.session) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => state.admin) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-07' }))

import DutyPatternPanel from '../DutyPatternPanel'
import DutyPatternClient, { type DutyPatternRow } from '../DutyPatternClient'
import DeviationLoadBanner from '@/components/deviations/DeviationLoadBanner'

function findElement(node: unknown, type: unknown): ReactElement | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const hit = findElement(n, type); if (hit) return hit }
    return null
  }
  const el = node as ReactElement<{ children?: unknown }>
  if (el.type === type) return el
  return findElement(el.props?.children, type)
}
function textOf(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf((node as ReactElement<{ children?: unknown }>).props?.children)
}

const UNFILED = 'No duty (day off, not filed)'
const A = 'det-A'
const B = 'det-B'
// In-scope (site A) day rows the session client returns after RLS; the guard also worked at site B on 2026-10-05,
// which RLS hides from the viewer.
const sessionTables: Tables = {
  dtr_entries: [
    { work_date: '2026-10-10', status: 'present', shift: 'DS', time_in: null, time_out: null, hours_rendered: 8, detachment_id: A, flag_type: null, is_extension: false, is_undertime: false },
    { work_date: '2026-10-07', status: 'day_off', shift: null, time_in: null, time_out: null, hours_rendered: null, detachment_id: A, flag_type: null, is_extension: false, is_undertime: false },
    { work_date: '2026-10-02', status: 'day_off', shift: null, time_in: null, time_out: null, hours_rendered: null, detachment_id: A, flag_type: null, is_extension: false, is_undertime: false },
  ],
  guard_movement_reports: [{ movement_type: 'on_vacation_leave', effective_date: '2026-10-01', expected_return: null, review_status: 'acknowledged' }],
  detachments: [{ id: A, name: 'Store A' }],
  guard_soundoffs: [],
}
// A duty day as the all-site read returns it, with the filing start date of that day's site.
const dutyAt = (d: string, filingStart: string | null) => ({ work_date: d, status: 'present', detachments: { dtr_filing_start_date: filingStart } })
const onDuty = (d: string) => dutyAt(d, '2026-01-01')
// All-site view (admin client): the present days include the B day that closes the open-ended leave.
const adminTables: Tables = {
  dtr_entries: [
    { work_date: '2026-10-02', status: 'day_off' }, onDuty('2026-10-05'),
    { work_date: '2026-10-07', status: 'day_off' }, onDuty('2026-10-10'),
    // rows filed at B: these days are not blank, so no unfiled day off is added in the shared fixture
    { work_date: '2026-10-06', status: 'absent' }, { work_date: '2026-10-08', status: 'absent' }, { work_date: '2026-10-09', status: 'absent' },
  ],
}
const streakRows = [
  { work_date: '2026-10-05', duty_streak_days: 5, off_streak_days: null }, // worked at B: not rendered
  { work_date: '2026-10-07', duty_streak_days: null, off_streak_days: 2 },
  { work_date: '2026-10-10', duty_streak_days: 6, off_streak_days: null },
]

async function render(isAdmin = false) {
  const tree = await DutyPatternPanel({ guardId: 'g1', focusDate: '2026-10-07', isAdmin })
  const el = findElement(tree, DutyPatternClient)
  expect(el).not.toBeNull()
  return { tree, rows: (el!.props as { rows: DutyPatternRow[] }).rows }
}

beforeEach(() => {
  state.sessionReads = []; state.adminReads = []; state.adminRpcArgs = []
  state.session = client(sessionTables, state.sessionReads)
  state.admin = client(adminTables, state.adminReads, streakRows, state.adminRpcArgs)
})

describe('DutyPatternPanel row scope', () => {
  it('day rows and leave come from the session client; only the all-site duty-date read and the streak RPC use the admin client', async () => {
    await render()
    expect(state.sessionReads.filter((t) => t === 'dtr_entries')).toHaveLength(1) // day rows only, no unbounded duty-dates read
    expect(state.adminReads).toEqual(['dtr_entries'])
    expect(state.adminRpcArgs).toEqual([expect.objectContaining({ p_guard_id: 'g1' })])
  })

  it('a home guard back on duty at another site after leave is NOT leave-covered on later in-scope rows', async () => {
    const { rows } = await render()
    const label = (d: string) => rows.find((r) => r.workDate === d)?.statusLabel
    expect(label('2026-10-02')).toBe('Leave-covered') // before the first duty day (the B day, 2026-10-05)
    expect(label('2026-10-07')).toBe('day_off')        // after it: leave closed by the other-site duty day
    expect(label('2026-10-10')).toBe('present')
  })

  // Failure caught: the other-site duty day (10-05) listed as an unfiled day off, which would also show that site's day to this viewer.
  it('adds an unfiled day off only for dates with no row at any site', async () => {
    const blank = ['2026-10-06', '2026-10-08', '2026-10-09']
    state.admin = client({ dtr_entries: adminTables.dtr_entries!.filter((r) => !blank.includes((r as { work_date: string }).work_date)) }, state.adminReads, streakRows, state.adminRpcArgs)
    const { rows } = await render(true)
    expect(rows.filter((r) => r.statusLabel === UNFILED).map((r) => r.workDate)).toEqual(['2026-10-09', '2026-10-08', '2026-10-06'])
    expect(rows.some((r) => r.workDate === '2026-10-05')).toBe(false)
    // Below the admin tier the same break starts at a duty of site B, so describing it would give that duty away.
    expect((await render()).rows.some((r) => r.statusLabel.startsWith('No duty'))).toBe(false)
  })

  const ownDay = (d: string) => ({ ...(sessionTables.dtr_entries![0] as object), work_date: d })
  const noDuty = (rows: DutyPatternRow[]) => rows.filter((r) => r.statusLabel.startsWith('No duty')).map((r) => [r.workDate, r.statusLabel])

  // Failure caught: a viewer below the admin tier telling a blank day from a day filed absent at a site they do not handle.
  it('below the admin tier, a blank day and a day with a hidden absence between two own duties give identical rows', async () => {
    const duties = ['2026-10-10', '2026-10-07', '2026-10-05']
    state.session = client({ ...sessionTables, guard_movement_reports: [], dtr_entries: duties.map(ownDay) }, state.sessionReads)
    const view = async (elsewhere: unknown[], isAdmin = false) => {
      state.admin = client({ dtr_entries: [...[...duties].reverse().map(onDuty), ...elsewhere] }, state.adminReads, streakRows, state.adminRpcArgs)
      return render(isAdmin)
    }
    const hidden = [{ work_date: '2026-10-08', status: 'absent' }]
    const blank = await view([])
    const absent = await view(hidden)
    expect(absent.rows).toEqual(blank.rows)
    expect(noDuty(absent.rows)).toEqual([['2026-10-09', 'No duty'], ['2026-10-08', 'No duty'], ['2026-10-06', 'No duty']])
    expect(textOf(absent.tree)).not.toContain('day off, not filed')
    // The admin tier reads every row, so it keeps the full wording and only for truly blank days.
    const admin = await view(hidden, true)
    expect(noDuty(admin.rows)).toEqual([['2026-10-09', UNFILED], ['2026-10-06', UNFILED]])
    expect(textOf(admin.tree)).toContain(UNFILED)
  })

  // Failure caught: a leave day the viewer can read listed as a day without duty, or every leave day listed when the leave read fails.
  it('adds no row for a day inside a leave the viewer can read, and none at all when that read fails', async () => {
    const duties = ['2026-10-07', '2026-10-05']
    const leave = { movement_type: 'on_sick_leave', effective_date: '2026-10-06', expected_return: '2026-10-07', review_status: 'acknowledged' }
    const session = client({ ...sessionTables, guard_movement_reports: [leave], dtr_entries: duties.map(ownDay) }, state.sessionReads)
    state.session = session
    state.admin = client({ dtr_entries: duties.map(onDuty) }, state.adminReads, streakRows, state.adminRpcArgs)
    expect(noDuty((await render()).rows)).toEqual([])

    const broken: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in']) broken[m] = () => broken
    broken.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'boom' }, status: 500 }).then(ok)
    state.session = { ...session, from: (table: string) => (table === 'guard_movement_reports' ? broken : session.from(table)) }
    expect(noDuty((await render()).rows)).toEqual([])
  })

  // Failure caught: a day off on the first or last day of the window dropped below the admin tier, because the duty on the
  // other side of it is just outside the window.
  it('lists a day off at either edge of the window when the viewer own duty just outside bounds it', async () => {
    const duties = ['2026-10-22', '2026-10-20', '2026-09-24', '2026-09-22'] // window 09-23 .. 10-21
    state.session = client({ ...sessionTables, guard_movement_reports: [], dtr_entries: duties.map(ownDay) }, state.sessionReads)
    state.admin = client({ dtr_entries: [...duties].reverse().map(onDuty) }, state.adminReads, streakRows, state.adminRpcArgs)
    const { rows } = await render()
    expect(rows.map((r) => r.workDate)).toEqual(['2026-10-21', '2026-10-20', '2026-09-24', '2026-09-23'])
    expect(noDuty(rows)).toEqual([['2026-10-21', 'No duty'], ['2026-09-23', 'No duty']])
  })

  // Failure caught: a guard moved to a site that was not filing yet shown days off, because the loader did not pass that
  // site's filing start date through.
  it('lists a blank day only once the site of the next duty is filing, for both tiers', async () => {
    const duties = ['2026-10-07', '2026-10-05']
    state.session = client({ ...sessionTables, guard_movement_reports: [], dtr_entries: duties.map(ownDay) }, state.sessionReads)
    const listed = async (filingStart: string | null, isAdmin: boolean) => {
      state.admin = client({ dtr_entries: [onDuty('2026-10-05'), dutyAt('2026-10-07', filingStart)] }, state.adminReads, streakRows, state.adminRpcArgs)
      return noDuty((await render(isAdmin)).rows).map(([date]) => date)
    }
    for (const isAdmin of [true, false]) {
      expect(await listed('2026-10-07', isAdmin)).toEqual([])
      expect(await listed(null, isAdmin)).toEqual([])
      expect(await listed('2026-10-06', isAdmin)).toEqual(['2026-10-06'])
    }
  })

  it('only in-scope rendered rows are tinted by the streak output, and the streak numbers still count other sites', async () => {
    const { rows } = await render()
    expect(rows.map((r) => r.workDate)).toEqual(['2026-10-10', '2026-10-07', '2026-10-02'])
    expect(rows.find((r) => r.workDate === '2026-10-10')).toMatchObject({ dutyStreak: 6, rowCls: expect.stringContaining('bg-red-100') })
    expect(rows.find((r) => r.workDate === '2026-10-07')).toMatchObject({ offStreak: 2 })
  })

  it('no other-site date, time, detachment or leave-closing date reaches the props', async () => {
    const { rows } = await render()
    const json = JSON.stringify(rows)
    expect(json).not.toContain('2026-10-05')
    expect(json).not.toContain(B)
    expect(rows.every((r) => r.detachmentId === A)).toBe(true)
    // the client component receives rows + isAdmin only: no dutyDates / streak list rides along
    const el = findElement((await DutyPatternPanel({ guardId: 'g1', focusDate: '2026-10-07' })), DutyPatternClient)
    expect(Object.keys(el!.props as object).sort()).toEqual(['isAdmin', 'rows'])
  })

  it('the legend says streak counts include days worked at other sites that are not listed', async () => {
    const { tree } = await render()
    expect(textOf(tree)).toContain('Streak counts include days worked at other sites, which are not listed here.')
  })

  it('a failed all-site duty-date read is surfaced, not read as "no leave"', async () => {
    state.admin = {
      ...client(adminTables, state.adminReads, streakRows),
      from: () => {
        const res = { data: null, error: { message: 'boom' }, status: 500 }
        const chain: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'in', 'gte', 'lte', 'is', 'order']) chain[m] = () => chain
        chain.range = async () => res
        chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(res).then(ok)
        return chain
      },
    }
    const { tree } = await render()
    const banner = findElement(tree, DeviationLoadBanner)
    expect(banner).not.toBeNull()
    expect((banner!.props as { failure: { sources: string[] } }).failure.sources).toContain('duty dates')
  })
})
