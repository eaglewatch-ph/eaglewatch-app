// lib/biometrics/violations/dar-blind.ts
//
// Three DAR-blind violation detectors. Each reads only DerivedEvent[] +
// detachment master data. No dar_entries dependency.

import type { DerivedEvent } from '../types'

export type DetectedViolation = {
  guardCode: string
  workDate: string
  shift: 'DS' | 'NS'
  violationType:
    | 'successive_do'
    | 'workday_pattern'
    | 'excessive_io'
  violationData: Record<string, unknown>
  sourceEventCsvRows: number[]
}

const EXCESSIVE_IO_THRESHOLD = 5

export function detectExcessiveIO(events: DerivedEvent[]): DetectedViolation[] {
  const out: DetectedViolation[] = []
  for (const e of events) {
    if (e.eventType === 'ambiguous') continue
    if (e.clusterSizeIn >= EXCESSIVE_IO_THRESHOLD || e.clusterSizeOut >= EXCESSIVE_IO_THRESHOLD) {
      out.push({
        guardCode: e.guardCode,
        workDate: e.workDate,
        shift: e.shift,
        violationType: 'excessive_io',
        violationData: {
          clusterSizeIn: e.clusterSizeIn,
          clusterSizeOut: e.clusterSizeOut,
          threshold: EXCESSIVE_IO_THRESHOLD,
        },
        sourceEventCsvRows: e.sourceScanCsvRows,
      })
    }
  }
  return out
}

export type SuccessiveDOContext = {
  /** From detachments.md_bdo_pattern; null = no rotation defined. */
  mdBdoPattern: '4:1' | '5:1' | '6:1' | null
  /** YYYY-MM-DD inclusive. */
  periodStart: string
  /** YYYY-MM-DD inclusive. */
  periodEnd: string
}

export function detectSuccessiveDO(
  events: DerivedEvent[],
  ctx: SuccessiveDOContext,
): DetectedViolation[] {
  if (!ctx.mdBdoPattern) return []

  // Group events by guard.
  const byGuard = new Map<string, Set<string>>()
  for (const e of events) {
    if (e.eventType === 'ambiguous') continue
    const set = byGuard.get(e.guardCode) ?? new Set<string>()
    set.add(e.workDate)
    byGuard.set(e.guardCode, set)
  }

  // Generate full date range for the period.
  const allDates = enumerateDates(ctx.periodStart, ctx.periodEnd)

  const out: DetectedViolation[] = []
  for (const [guardCode, scanned] of byGuard) {
    // Find runs of consecutive missing dates.
    const runs: string[][] = []
    let current: string[] = []
    for (const d of allDates) {
      if (!scanned.has(d)) {
        current.push(d)
      } else {
        if (current.length >= 2) runs.push(current)
        current = []
      }
    }
    if (current.length >= 2) runs.push(current)

    for (const run of runs) {
      out.push({
        guardCode,
        workDate: run[0],
        shift: 'DS',                              // successive_do is shift-agnostic; pin to DS
        violationType: 'successive_do',
        violationData: { missingDates: run, pattern: ctx.mdBdoPattern },
        sourceEventCsvRows: [],
      })
    }
  }
  return out
}

function enumerateDates(startYmd: string, endYmd: string): string[] {
  const out: string[] = []
  const start = Date.UTC(
    Number(startYmd.slice(0, 4)),
    Number(startYmd.slice(5, 7)) - 1,
    Number(startYmd.slice(8, 10)),
  )
  const end = Date.UTC(
    Number(endYmd.slice(0, 4)),
    Number(endYmd.slice(5, 7)) - 1,
    Number(endYmd.slice(8, 10)),
  )
  for (let t = start; t <= end; t += 86_400_000) {
    const d = new Date(t)
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`)
  }
  return out
}

export function detectWorkdayPattern(
  events: DerivedEvent[],
  ctx: SuccessiveDOContext,
): DetectedViolation[] {
  if (!ctx.mdBdoPattern) return []

  const [workStr, offStr] = ctx.mdBdoPattern.split(':')
  const work = Number(workStr)
  const off = Number(offStr)
  const cycleLen = work + off

  const periodDays = enumerateDates(ctx.periodStart, ctx.periodEnd).length
  // Expected min work days = floor((periodDays / cycleLen) * work).
  const expectedMin = Math.floor((periodDays / cycleLen) * work)

  const byGuard = new Map<string, Set<string>>()
  for (const e of events) {
    if (e.eventType === 'ambiguous') continue
    const set = byGuard.get(e.guardCode) ?? new Set<string>()
    set.add(e.workDate)
    byGuard.set(e.guardCode, set)
  }

  const out: DetectedViolation[] = []
  for (const [guardCode, scanned] of byGuard) {
    if (scanned.size < expectedMin) {
      out.push({
        guardCode,
        workDate: ctx.periodStart,
        shift: 'DS',
        violationType: 'workday_pattern',
        violationData: {
          workDaysScanned: scanned.size,
          expectedMin,
          periodDays,
          pattern: ctx.mdBdoPattern,
        },
        sourceEventCsvRows: [],
      })
    }
  }
  return out
}
