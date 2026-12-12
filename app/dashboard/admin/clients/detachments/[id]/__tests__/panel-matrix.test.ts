import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import type { StaffRow } from '@/lib/staffing/on-duty'
import { groupPools, type PoolMemberRow } from '@/lib/detachments/pools'
import { buildPanelMatrix, panelMemberIds } from '../panel-matrix'

// 2026-06-08 is a Monday.
const TODAY = '2026-06-08'
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const

function flat(detachmentId: string, label: string, ds: number, ns = 0, extra: Partial<IdofEntry> = {}): IdofEntry {
  const cols: Record<string, number> = {}
  for (const d of DOW) { cols[`${d}_ds_count`] = ds; cols[`${d}_ns_count`] = ns }
  return {
    id: `id-${label}`, idof_number: label, detachment_id: detachmentId, start_date: '2026-01-01', end_date: null,
    request_type: 'increase', post_type: 'permanent', shift: 'day', ...cols, ...extra,
  } as unknown as IdofEntry
}

let seq = 0
function staff(detachmentId: string, status: string, n: number, employee_type = 'guard'): StaffRow[] {
  return Array.from({ length: n }, () => ({ id: `e${++seq}`, detachment_id: detachmentId, employee_type, status }))
}

const row = (id: string, name: string, parent: string | null, ratio: string | null, extra: Partial<PoolMemberRow> = {}): PoolMemberRow =>
  ({ id, name, parent_detachment_id: parent, status: 'operational', end_date: null, ds_count: null, ns_count: null, start_date: null, reliever_ratio: ratio, ...extra })

function resolve(rows: PoolMemberRow[]) {
  const { pools, poolOf } = groupPools(rows, TODAY)
  return { pools, poolOf, rowsById: new Map(rows.map((r) => [r.id, r])) }
}

const NONE: ReadonlySet<string> = new Set()
const common = { overdueIds: NONE, mainOfficeId: null as string | null, today: TODAY, permanentCovered: NONE }

// Main M (4:1, 10 DS flat, 14 on duty, 1 incoming) + sub S (6:1, 3 DS flat, 5 on duty).
const MS = resolve([row('M', 'Main Det', null, '4:1'), row('S', 'Sub Det', 'M', '6:1')])
const msIdof = [flat('M', 'M-1', 10), flat('S', 'S-1', 3)]
const msStaff = [...staff('M', 'on_duty', 14), ...staff('M', 'issued_assignment_order', 1), ...staff('S', 'on_duty', 5)]

describe('panelMemberIds', () => {
  it('a main reads all its members; a sub reads only itself; unlinked and terminated read themselves', () => {
    expect(panelMemberIds('M', MS)).toEqual(['M', 'S'])
    expect(panelMemberIds('S', MS)).toEqual(['S'])
    const U = resolve([row('U', 'Unlinked', null, '5:1')])
    expect(panelMemberIds('U', U)).toEqual(['U'])
    const T = resolve([row('T', 'Gone', null, '5:1', { status: 'terminated' })])
    expect(panelMemberIds('T', T)).toEqual(['T'])
  })
})

describe('buildPanelMatrix', () => {
  it('a main with a sub: one pooled matrix on the main ratio, labelled, with the verdict', () => {
    const { matrix, mainLink } = buildPanelMatrix({ ...common, detachmentId: 'M', resolved: MS, idofRows: msIdof, staff: msStaff })
    // permDs 13, K 4 (the sub's 6:1 is ignored), onDuty 19 (the IAO is incoming, not on duty)
    expect(matrix).toMatchObject({
      requiredRegularManpower: 13, neededTodayDs: 13, totalActiveOnDuty: 19, incoming: 1,
      lackingOrDayoff: 6, lackingOrDayoffLabel: 'WITH_DAY_OFF', relieverRatio: 4,
      regRelieverDs: 3.25, netRequiredRelievers: 3, relieverDelta: 3, relieverDeltaLabel: 'EXCESS',
      poolLabel: 'Pooled: Main Det + 1 sub-detachment', verdictHidden: false, pooledNotes: [],
    })
    expect(mainLink).toBeNull()
  })

  it('the main page labels a sub line generically (its page lists only its own IDOFs)', () => {
    const { matrix } = buildPanelMatrix({ ...common, detachmentId: 'M', resolved: MS, idofRows: msIdof, staff: msStaff })
    const mon = matrix.weekly[0]
    expect(mon.idofSources.ds).toContain('M-1')
    expect(mon.idofSources.ds).toContain('pooled sub-detachment')
    expect(mon.idofSources.ds).not.toContain('S-1')
  })

  it('a sub: own posts and staff only, no verdict, a link to the main', () => {
    // Even if the caller hands in the main's rows too, none of them may reach the sub's matrix.
    const { matrix, mainLink } = buildPanelMatrix({ ...common, detachmentId: 'S', resolved: MS, idofRows: msIdof, staff: msStaff })
    expect(matrix).toMatchObject({
      requiredRegularManpower: 3, totalActiveOnDuty: 5, incoming: 0, relieverRatio: 6,
      verdictHidden: true, poolLabel: null,
      pooledNotes: [{ subName: 'Sub Det', mainName: 'Main Det' }],
    })
    expect(mainLink).toEqual({ id: 'M', name: 'Main Det' })
  })

  it('an unlinked detachment: no label, no link, verdict shown, own ratio', () => {
    const U = resolve([row('U', 'Unlinked', null, '5:1')])
    const { matrix, mainLink } = buildPanelMatrix({
      ...common, detachmentId: 'U', resolved: U, idofRows: [flat('U', 'U-1', 5)], staff: staff('U', 'on_duty', 6),
    })
    expect(matrix).toMatchObject({
      requiredRegularManpower: 5, totalActiveOnDuty: 6, relieverRatio: 5, netRequiredRelievers: 1,
      poolLabel: null, verdictHidden: false, pooledNotes: [],
    })
    expect(mainLink).toBeNull()
  })

  it('a terminated detachment (no pool) still renders, on its own ratio', () => {
    const T = resolve([row('T', 'Gone', null, '4:1', { status: 'terminated' })])
    const { matrix } = buildPanelMatrix({ ...common, detachmentId: 'T', resolved: T, idofRows: [flat('T', 'T-1', 4)], staff: staff('T', 'on_duty', 4) })
    expect(matrix).toMatchObject({ requiredRegularManpower: 4, relieverRatio: 4, verdictHidden: false, poolLabel: null })
  })

  it('an SA at a client member does not count; one at the main office does', () => {
    const sa = [...staff('M', 'on_duty', 2, 'sa'), ...staff('OFFICE', 'on_duty', 1, 'sa')]
    const { matrix } = buildPanelMatrix({
      ...common, mainOfficeId: 'M', detachmentId: 'M', resolved: MS, idofRows: msIdof, staff: [...msStaff, ...sa],
    })
    // 19 guards + the two SAs at M, because M is the main office here; the OFFICE row is not a member.
    expect(matrix.totalActiveOnDuty).toBe(21)
  })
})
