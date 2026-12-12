// Export-only redaction (D3 + D17b in the AMENDMENTS file): delivery data is
// admin-only, and /api/export/ci-stats has no card-level self-gate of its own to
// lean on. Both helpers here are pure: strip/redact before the route serializes
// JSON or streams a CSV row.
//
// WHAT IS ADMIN-ONLY IS NOT DECIDED HERE. The field lists live in
// lib/ci-stats/viewer-projection.ts, which is the same rule the page and its two
// server actions apply — the export was fixed in the 09-11 pass and those three
// boundaries were not, which is precisely what happens when one consumer owns
// the list (design review 2026-09-14, P1). This file owns only the two things
// that are genuinely export-shaped:
//
//   1. The `delivery` key is dropped ENTIRELY, `awaiting` included, where the
//      page projection keeps `awaiting` (LagCard and insights' L5 rule render it
//      to every viewer). The export has no card to feed, and the JSON export
//      schema (CI_SCHEMA, v2) publishes the key as absent for a non-admin.
//   2. The CSV EMPTIES an admin-only cell instead of deleting the key, because
//      CI_SCHEMA.csv_columns is a published fixed column order.
//
// guard_days is a COUNT, not a rate (D11a governs per-guard-day RATES, not this
// denominator), and a non-admin's browser already has it in the page's own RSC
// payload — so it is NOT stripped here.
import type { CiStatsResult } from './types'
import {
  CI_ADMIN_ONLY_DELIVERY_FIELDS, CI_ADMIN_ONLY_DATA_QUALITY_FIELDS, CI_ADMIN_ONLY_ROW_COLUMNS,
  type CiViewerDataQuality,
} from './viewer-projection'
import { CI_CSV_COLUMNS } from './csv-columns'

type CiCsvColumn = (typeof CI_CSV_COLUMNS)[number]
const ADMIN_ONLY_COLUMNS: ReadonlySet<string> = new Set(CI_ADMIN_ONLY_ROW_COLUMNS)

// `no_delivery_record` and `bounced_failed` really are absent from a non-admin's
// data_quality object (not merely zeroed), so they are typed optional rather than
// cast away at the call site — same shape `delivery` already uses below. The type
// is the shared one: the export and the page redact the same two counters.
export type CiStatsExportDataQuality = CiViewerDataQuality
export type CiStatsExportSummary = Omit<CiStatsResult, 'delivery' | 'data_quality'> & {
  delivery?: CiStatsResult['delivery']
  data_quality: CiStatsExportDataQuality
}

/** Admin: returned unchanged. Non-admin: `delivery` key omitted entirely and
 *  BOTH delivery-derived data_quality counters dropped. JSON twin of
 *  redactCsvCellForExport below — keep both in sync with D17b.
 *
 *  🚨 `bounced_failed` used to survive this strip (Codex review 2026-09-11,
 *  finding 1), and a test asserted that it did. It is a delivery outcome, and
 *  DataQualityList.tsx already treats it as admin-only on the page — it renders
 *  "no delivery record · bounced or failed" behind `isAdmin` as ONE row. So the
 *  same number was internal in the UI and public in the export. Both counters
 *  are dropped here, matching the UI's own rule. */
export function stripDeliveryForExport(r: CiStatsResult, isAdmin: boolean): CiStatsExportSummary {
  if (isAdmin) return r
  const { delivery: _delivery, data_quality, ...rest } = r
  const dq: CiViewerDataQuality = { ...data_quality }
  for (const f of CI_ADMIN_ONLY_DATA_QUALITY_FIELDS) delete dq[f]
  return { ...rest, data_quality: dq }
}

/** CSV twin of stripDeliveryForExport's JSON rule (D3/D17b): an admin-only
 *  COLUMN stays (the CSV column order is fixed across schema versions and CI_SCHEMA.csv_columns is published) but
 *  its VALUE is emptied for a non-admin. Every other column, including
 *  similarly-named ones like `review_status`, passes through unchanged — scoped
 *  to the exact column keys in CI_ADMIN_ONLY_ROW_COLUMNS, not a name pattern. */
export function redactCsvCellForExport(column: CiCsvColumn, value: unknown, isAdmin: boolean): unknown {
  if (!isAdmin && ADMIN_ONLY_COLUMNS.has(column)) return ''
  return value
}

// Referenced so the delivery-field list is not an unused import: the whole-key
// drop above subsumes it, and this is the assertion that says so out loud — if a
// delivery field is ever classified viewer-safe, this file still drops it and
// that is a deliberate export decision, not an oversight.
void CI_ADMIN_ONLY_DELIVERY_FIELDS
