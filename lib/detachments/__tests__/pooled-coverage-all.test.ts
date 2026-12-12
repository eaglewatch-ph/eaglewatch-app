import { describe, it, expect } from 'vitest'
import { loadPooledCoverageAll } from '../effective-required-today'
import type { IdofEntry } from '@/types/master-lists'

const T = '2026-10-12'
const DS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

type DetRow = {
  id: string; name: string; parent_detachment_id: string | null; status: string; end_date: string | null
  reliever_ratio: string | null; is_main_office: boolean; clients: { name: string } | null
}
const det = (id: string, over: Partial<DetRow> = {}): DetRow => ({
  id, name: id, parent_detachment_id: null, status: 'operational', end_date: null, reliever_ratio: '4:1',
  is_main_office: false, clients: { name: 'Accenture' }, ...over,
})
// A permanent line: `ds` day posts and `ns` night posts every weekday; `type` picks permanent / temporary, `request` increase / decrease.
function line(detachmentId: string, ds: number, ns: number, over: Record<string, unknown> = {}): IdofEntry {
  const row: Record<string, unknown> = {
    id: `idof-${detachmentId}-${ds}-${ns}-${String(over.post_type ?? 'permanent')}-${String(over.request_type ?? 'increase')}`,
    detachment_id: detachmentId, post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null, ...over,
  }
  DS.forEach((k) => { row[k] = ds })
  NS.forEach((k) => { row[k] = ns })
  return row as unknown as IdofEntry
}
type Emp = { id: string; detachment_id: string | null; employee_type: string; status: string }
const emps = (detachmentId: string, n: number): Emp[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${detachmentId}-g${i}`, detachment_id: detachmentId, employee_type: 'guard', status: 'on_duty' }))

type Tables = { detachments?: DetRow[]; idof_entries?: IdofEntry[]; employees?: Emp[]; v_overdue_movements?: Array<{ id: string; guard_id: string }> }

// Minimal PostgREST stand-in returning the EXACT shapes selected (the clients embed is on the detachment rows).
// Date / status filters other than .in / .eq are no-ops: the fixture rows are already in range.
function fakeDb(tables: Tables, error?: { table: string }) {
  return {
    from(table: string) {
      let rows = ((tables as Record<string, unknown[]>)[table] ?? []) as Record<string, unknown>[]
      const q = {
        select: () => q,
        in(col: string, ids: string[]) { rows = rows.filter((r) => ids.includes(r[col] as string)); return q },
        eq(col: string, v: unknown) { rows = rows.filter((r) => r[col] === v); return q },
        lte: () => q, or: () => q, not: () => q, order: () => q,
        range: (from: number, to: number) =>
          Promise.resolve(error?.table === table ? { data: null, error: { message: 'boom' } } : { data: rows.slice(from, to + 1), error: null }),
        maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
      }
      return q
    },
  }
}

const poolWorld = (): Tables => ({
  detachments: [det('M', { name: 'Cybergate' }), det('S', { name: 'Cybergate ADHOC', parent_detachment_id: 'M' })],
  idof_entries: [line('M', 3, 0, { request_type: 'decrease' }), line('M', 0, 3), line('S', 5, 0)],
  employees: [...emps('M', 4), ...emps('S', 1)],
})

describe('loadPooledCoverageAll — live requirement and live on-duty from ONE membership read', () => {
  it('main −3 DS / +3 NS plus a sub +5 DS: ONE entry keyed by the main, required 5 (a per-detachment sum would say 8)', async () => {
    const out = await loadPooledCoverageAll(fakeDb(poolWorld()), T)
    expect([...out.keys()]).toEqual(['M'])
    expect(out.get('M')).toEqual({ name: 'Cybergate', clientName: 'Accenture', required: 5, onDuty: 5, incoming: 0, subCount: 1 })
  })

  it('after an unlink the former sub is its own entry and the main no longer counts the sub’s guards (never 18 guards from 12 employees)', async () => {
    const world = poolWorld()
    world.detachments = [det('M', { name: 'Cybergate' }), det('S', { name: 'Cybergate ADHOC' })]
    const out = await loadPooledCoverageAll(fakeDb(world), T)
    expect(out.get('M')).toMatchObject({ required: 3, onDuty: 4, subCount: 0 })
    expect(out.get('S')).toMatchObject({ required: 5, onDuty: 1, subCount: 0 })
  })

  it('a terminated sub is not a member; a terminated detachment has no entry', async () => {
    const world = poolWorld()
    world.detachments = [det('M', { name: 'Cybergate' }), det('S', { parent_detachment_id: 'M', status: 'terminated', end_date: '2026-10-01' })]
    const out = await loadPooledCoverageAll(fakeDb(world), T)
    expect([...out.keys()]).toEqual(['M'])
    expect(out.get('M')).toMatchObject({ required: 3, onDuty: 4, subCount: 0 })
  })

  it('a client embed delivered as an array, or missing, still yields a client name or null', async () => {
    const world = poolWorld()
    world.detachments = [
      { ...det('M'), clients: [{ name: 'Array Co' }] as unknown as DetRow['clients'] },
      det('X', { clients: null }),
    ]
    const out = await loadPooledCoverageAll(fakeDb(world), T)
    expect(out.get('M')?.clientName).toBe('Array Co')
    expect(out.get('X')?.clientName).toBeNull()
  })

  it('a failed read throws (never a short, silent map)', async () => {
    await expect(loadPooledCoverageAll(fakeDb(poolWorld(), { table: 'detachments' }), T)).rejects.toThrow()
    await expect(loadPooledCoverageAll(fakeDb(poolWorld(), { table: 'employees' }), T)).rejects.toThrow()
  })
})
