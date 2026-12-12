// lib/biometrics/scan-events.ts
//
// Compose dedup + disambiguation into a flat list of DerivedEvent rows
// keyed by (guard, work_date, shift). Pairs in-side and out-side clusters
// within the same key; emits orphan_in / orphan_out when only one side
// is present; preserves ambiguous flags from disambiguation.

import { assignClusterToShift, type DetachmentShiftTimes } from './scan-disambiguation'
import type { DerivedEvent, ScanCluster, ShiftAssignment } from './types'

type Slot = {
  in?:  { cluster: ScanCluster; assignment: ShiftAssignment }
  out?: { cluster: ScanCluster; assignment: ShiftAssignment }
}

export function deriveEvents(
  clusters: ScanCluster[],
  times: DetachmentShiftTimes,
): DerivedEvent[] {
  const slots = new Map<string, Slot>()
  const ambiguous: DerivedEvent[] = []

  for (const c of clusters) {
    const a = assignClusterToShift(c, times)
    if (!a) continue

    if (a.ambiguous) {
      ambiguous.push({
        guardCode: c.guardCode,
        workDate: a.workDate,
        shift: a.shift,
        eventType: 'ambiguous',
        inAt: null,
        outAt: null,
        clusterSizeIn: 0,
        clusterSizeOut: 0,
        sourceScanCsvRows: c.scans.map(s => s.csvRowIndex),
      })
      continue
    }

    const key = `${c.guardCode}|${a.workDate}|${a.shift}`
    const slot = slots.get(key) ?? {}
    if (a.side === 'in') slot.in = { cluster: c, assignment: a }
    else slot.out = { cluster: c, assignment: a }
    slots.set(key, slot)
  }

  const events: DerivedEvent[] = []
  for (const [key, slot] of slots) {
    const [guardCode, workDate, shift] = key.split('|')
    const inAt  = slot.in?.cluster.startAt ?? null
    const outAt = slot.out?.cluster.startAt ?? null
    const eventType =
      slot.in && slot.out ? 'paired'
      : slot.in ? 'orphan_in'
      : 'orphan_out'
    const sourceRows: number[] = []
    if (slot.in)  sourceRows.push(...slot.in.cluster.scans.map(s => s.csvRowIndex))
    if (slot.out) sourceRows.push(...slot.out.cluster.scans.map(s => s.csvRowIndex))
    events.push({
      guardCode,
      workDate,
      shift: shift as 'DS' | 'NS',
      eventType,
      inAt,
      outAt,
      clusterSizeIn:  slot.in?.cluster.scans.length  ?? 0,
      clusterSizeOut: slot.out?.cluster.scans.length ?? 0,
      sourceScanCsvRows: sourceRows.sort((a, b) => a - b),
    })
  }

  return [...events, ...ambiguous]
}
