// lib/deployment-stats/summary-source-status.ts
//
// How each Daily Report row gets its numbers TODAY — the per-row pill, the
// scoreboard and the category filter all read this. Client-safe, pure.
//
// The machine-readable source of "manually enterable" is MANUAL_SECTIONS in
// ./manual (the registry the Manual Entry form itself renders from), and it
// is per (metric, dim): some app-computed metrics carry manual-only sub-dims
// (AWOL 2nd/3rd notices, warning double/triple). coverage.ts has no manual
// marker — do not try to derive this from it.

import { coverageFor } from './coverage'
import { MANUAL_SECTIONS } from './manual'
import type { SummaryRowDef } from './summary-rows'

export type SummarySourceStatus = 'app' | 'manual' | 'sheet_only' | 'derived'

export const SUMMARY_STATUS_META: Record<
  SummarySourceStatus,
  { label: string; desc: string; tone: 'emerald' | 'indigo' | 'gray' | 'slate' }
> = {
  app: {
    label: 'App-computed',
    desc: 'Filled from app records by the nightly statistics rollup — nothing to encode.',
    tone: 'emerald',
  },
  manual: {
    label: 'Manual entry',
    desc: 'Hand-entered on the Manual Entry tab — somebody still types this.',
    tone: 'indigo',
  },
  sheet_only: {
    label: 'Historical only',
    desc: 'Sheet-era data exists, but nothing fills this anymore — the series stopped when sheet encoding stopped.',
    tone: 'gray',
  },
  derived: {
    label: 'Derived',
    desc: 'Computed from other rows in this table — never encoded directly. Each cell is tinted by where its ingredients came from.',
    tone: 'slate',
  },
}

export const SUMMARY_STATUS_ORDER: SummarySourceStatus[] = ['app', 'manual', 'sheet_only', 'derived']

/** Read-defaults-only URL value for the category filter (`cat`). */
export function parseSummaryStatus(raw: string | undefined): SummarySourceStatus | null {
  return raw === 'app' || raw === 'manual' || raw === 'sheet_only' || raw === 'derived' ? raw : null
}

/** (metricKey -> enterable dims), with the autoTotal 'total' included and
 *  free-dim metrics mapped to null = every dim counts as manual. */
function buildManualPairs(): Map<string, Set<string> | null> {
  const map = new Map<string, Set<string> | null>()
  for (const section of MANUAL_SECTIONS) {
    for (const m of section.metrics) {
      if (m.kind === 'free-dims') {
        map.set(m.key, null)
        continue
      }
      const dims = new Set(m.kind === 'scalar' ? [''] : (m.dims ?? []).map((d) => d.dim))
      if (m.autoTotal) dims.add('total')
      map.set(m.key, dims)
    }
  }
  return map
}
const MANUAL_PAIRS = buildManualPairs()

export function isManualPair(metricKey: string, dim: string): boolean {
  const dims = MANUAL_PAIRS.get(metricKey)
  if (dims === undefined) return false
  return dims === null || dims.has(dim)
}

/** All manual-enterable metric keys — the staleness loader's query scope. */
export function manualMetricKeys(): string[] {
  return [...MANUAL_PAIRS.keys()]
}

/** Category of one (metric, dim) series — the Overview tiles use this directly. */
export function metricSourceStatus(metricKey: string, dim: string): SummarySourceStatus {
  if (isManualPair(metricKey, dim)) return 'manual'
  return coverageFor(metricKey)?.appStart ? 'app' : 'sheet_only'
}

/** Escape hatch for rows the rules misclassify. Empty today — a future
 *  oddball gets an entry here plus an update to the pinned-registry test. */
export const SUMMARY_STATUS_OVERRIDES: Record<string, SummarySourceStatus> = {}

export function summaryRowStatus(def: SummaryRowDef): SummarySourceStatus {
  const override = SUMMARY_STATUS_OVERRIDES[def.id]
  if (override) return override
  if (def.op === 'diff' || def.terms.length > 1) return 'derived'
  const t = def.terms[0]
  return metricSourceStatus(t.metricKey, t.dim)
}
