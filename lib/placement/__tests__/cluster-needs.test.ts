import { describe, it, expect } from 'vitest'
import { computeClusterNeeds } from '../cluster-needs'
import type { IdofEntry } from '@/types/master-lists'

const T = '2026-10-12'
const DS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

// The EXACT shape of computeClusterNeeds' detachments select: id, name, area, status, end_date, parent_detachment_id,
// reliever_ratio, clients!client_id(name).
type DetRow = {
  id: string; name: string; area: string; status: string; end_date: string | null
  parent_detachment_id: string | null; reliever_ratio: string | null; clients: { name: string } | null
}
const det = (id: string, over: Partial<DetRow> = {}): DetRow => ({
  id, name: id, area: 'NCR', status: 'operational', end_date: null, parent_detachment_id: null,
  reliever_ratio: '4:1', clients: { name: 'Accenture' }, ...over,
})
const line = (detachmentId: string, perDay: number): IdofEntry => {
  const row: Record<string, unknown> = {
    id: `idof-${detachmentId}`, detachment_id: detachmentId, post_type: 'permanent', request_type: 'increase',
    start_date: '2026-01-01', end_date: null,
  }
  DS.forEach((k) => { row[k] = perDay })
  NS.forEach((k) => { row[k] = 0 })
  return row as unknown as IdofEntry
}
type Emp = { id: string; detachment_id: string; employee_type: string; status: string }
const emps = (detachmentId: string, n: number): Emp[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${detachmentId}-g${i}`, detachment_id: detachmentId, employee_type: 'guard', status: 'on_duty' }))
type Sup = { id: string; detachment_id: string; employee_id: string; position: string }

type Tables = { detachments?: DetRow[]; idof_entries?: IdofEntry[]; employees?: Emp[]; detachment_supervisors?: Sup[] }

function fakeDb(tables: Tables) {
  return {
    from(table: string) {
      let rows = ((tables as Record<string, unknown[]>)[table] ?? []) as Record<string, unknown>[]
      const q = {
        select: () => q,
        in(col: string, ids: string[]) { rows = rows.filter((r) => ids.includes(r[col] as string)); return q },
        eq(col: string, v: unknown) { rows = rows.filter((r) => r[col] === v); return q },
        lte: () => q, or: () => q, not: () => q, order: () => q,
        range: (from: number, to: number) => Promise.resolve({ data: rows.slice(from, to + 1), error: null }),
        maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
      }
      return q
    },
  }
}

describe('computeClusterNeeds — clusters pools, not members', () => {
  const world = (): Tables => ({
    detachments: [det('M', { name: 'Main' }), det('S', { name: 'Sub', parent_detachment_id: 'M', reliever_ratio: '6:1' })],
    idof_entries: [line('M', 5), line('S', 3)],
    employees: [...emps('M', 6), ...emps('S', 1)],
    detachment_supervisors: [],
  })

  it('main + sub, both geocoded → ONE need (the pool’s, at the main’s ratio) shared by both ids and one cluster key', async () => {
    const { needById, clusterByDet } = await computeClusterNeeds(fakeDb(world()), ['M', 'S'], T)
    // pool: needed 5 + 3 = 8; on duty 6 + 1 = 7 → 1 guard short; 8 / 4 = 2 relievers, cushion 0 → 2 lacking
    expect(needById.get('M')).toMatchObject({ need: 3, regularGap: 1, relieverGap: 2, source: 'live', requiredRegulars: 8, onDutyRegulars: 7, workRestRatio: '4:1' })
    expect(needById.get('S')).toEqual(needById.get('M'))
    expect(clusterByDet.get('S')?.key).toBe(clusterByDet.get('M')?.key)
    expect(clusterByDet.get('M')?.memberNames).toEqual(['Main', 'Sub'])
  })

  it('a geocoded sub under an UNgeocoded main still gets the main’s cluster need', async () => {
    const { needById, clusterByDet } = await computeClusterNeeds(fakeDb(world()), ['S'], T)
    expect(needById.has('M')).toBe(false)
    expect(needById.get('S')).toMatchObject({ need: 3, regularGap: 1, relieverGap: 2 })
    expect(clusterByDet.get('S')?.key).toBe('det:M')
  })

  it('two mains of one SA cluster combine, flooring reliever demand ONCE (3 + 3 posts at 4:1 → 1, not 0 + 0)', async () => {
    const t: Tables = {
      detachments: [det('A', { name: 'A' }), det('B', { name: 'B' })],
      idof_entries: [line('A', 3), line('B', 3)],
      employees: [],
      detachment_supervisors: [
        { id: 'r1', detachment_id: 'A', employee_id: 'sa1', position: 'Security Assistant' },
        { id: 'r2', detachment_id: 'B', employee_id: 'sa1', position: 'Security Assistant' },
      ],
    }
    const { needById } = await computeClusterNeeds(fakeDb(t), ['A', 'B'], T)
    expect(needById.get('A')).toMatchObject({ regularGap: 6, relieverGap: 1, need: 7 })
    expect(needById.get('B')).toEqual(needById.get('A'))
  })

  it('a terminated sub is not a member; an ungeocoded unrelated pool gets nothing', async () => {
    const t = world()
    t.detachments = [det('M', { name: 'Main' }), det('S', { name: 'Sub', parent_detachment_id: 'M', status: 'terminated', end_date: '2026-10-01' }), det('X')]
    t.idof_entries!.push(line('X', 2))
    const { needById } = await computeClusterNeeds(fakeDb(t), ['M'], T)
    expect(needById.get('M')).toMatchObject({ requiredRegulars: 5, onDutyRegulars: 6 })
    expect(needById.has('X')).toBe(false)
  })

  it('no geocoded ids → empty result', async () => {
    const { needById, clusterByDet } = await computeClusterNeeds(fakeDb(world()), [], T)
    expect(needById.size).toBe(0)
    expect(clusterByDet.size).toBe(0)
  })
})
