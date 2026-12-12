#!/usr/bin/env node
// Generates the Jan 2 – Apr 30 2026 sheet backfill migration for
// deployment_stat_daily (source='sheet') from the "Daily Report Computation -
// 2026" CSV dump.
//
//   node scripts/generate-sheet-stats-backfill.mjs            # write migration
//   node scripts/generate-sheet-stats-backfill.mjs --dry-run  # stats only
//
// THE GENERATED .sql IS NOT HAND-EDITED. Fix this script and re-run.
//
// -- How the sheet is laid out -----------------------------------------------
// The sheet is one column per WORKING DAY (weekends are simply not encoded) and
// one row per metric. Rows carry up to five levels of merged-cell labels in
// columns 0–4; a CSV export blanks every cell a merge spanned, so labels are
// sparse and CANNOT be forward-filled reliably. We therefore key rows by their
// ROW INDEX, with the labels recorded alongside purely as an assertion — if the
// sheet is ever re-exported with rows inserted, the label check fails loudly
// instead of silently writing the wrong metric.
//
// Dates come from the "Date" row (day-of-month only) plus month rollover: a
// Date value lower than its predecessor advances the month. The MONTH banner
// row is misaligned in the export and is deliberately not used. The resolution
// is cross-checked against the "Day" weekday row, which covers Jan–Apr.
//
// -- What is deliberately skipped --------------------------------------------
//   * Derived rows (section TOTAL / SUB TOTAL / NET MOVEMENT rows) — the app
//     computes its own totals and a stored sum would drift from its parts.
//   * Depo Part 4 (Total Guard Balance) — every Jan–Apr cell is 0; the block is
//     dead in the sheet.
//   * The CRITICAL SUMMARY and DAILY DATA blocks — re-derivations of primaries.
//     ONE exception, marked below: the Critical Summary's "Resigned" row is the
//     only place a resigned TOTAL is encoded with explicit zeros, so it is the
//     source for resigned/total.
//   * The older Beyond-12h / MANHOUR / Unmanned / Accessibility block (rows
//     91–97) where it is superseded by the "Additional Depo Metrics" block —
//     the former is entirely blank in Jan–Apr, the latter is the live encoding.
//   * '#REF!' cells (one, at hr_forwarded on 2026-02-26) and blanks. A blank is
//     "not encoded" and must not become a zero.

import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const CSV_PATH = process.argv.find((a) => a.endsWith('.csv'))
  ?? path.join(ROOT, 'scripts/fixtures/daily-report-sheet-2026.csv')
const MIGRATION_PATH = path.join(
  ROOT,
  'supabase/migrations/20260817130000_deployment_stats_sheet_backfill.sql',
)
const LATE_MIGRATION_PATH = path.join(
  ROOT,
  'supabase/migrations/20260819001000_deployment_stats_barracks_backfill.sql',
)

/** The sheet's encoding starts here; the app era takes over after this. */
export const FIRST_DAY = '2026-01-02'
export const LAST_DAY = '2026-04-30'

// ---------------------------------------------------------------------------
// Row map. `labels` is the row's non-empty label cells (cols 0–4), used as an
// assertion that the row index still means what we think it means.
// `skip` rows are declared dead ON PURPOSE — any row that is neither mapped nor
// skipped is a hard error, so a re-exported sheet can never silently lose data.
// ---------------------------------------------------------------------------
export const ROW_MAP = [
  { row: 5,  labels: ['Discipline', 'Resigned', 'Desirability', 'Desirable'], metric: 'resigned', dim: 'desirable' },
  { row: 6,  labels: ['Undesirable'], metric: 'resigned', dim: 'undesirable' },
  { row: 7,  labels: ['Dismissed'], metric: 'dismissed', dim: 'total' },
  { row: 8,  labels: ['AWOL Notice', '1st'], metric: 'awol_notice', dim: '1st' },
  { row: 9,  labels: ['2nd'], metric: 'awol_notice', dim: '2nd' },
  { row: 10, labels: ['3rd'], metric: 'awol_notice', dim: '3rd' },
  { row: 11, labels: ['4th -  AWOL Permanent'], metric: 'awol_notice', dim: '4th' },
  { row: 12, labels: ['Suspension', '5 Days'], metric: 'suspension', dim: '5d' },
  { row: 13, labels: ['10 Days'], metric: 'suspension', dim: '10d' },
  { row: 14, labels: ['15 Days'], metric: 'suspension', dim: '15d' },
  { row: 15, labels: ['Deferred'], metric: 'suspension', dim: 'deferred' },
  { row: 16, labels: ['Under Investigation (Preventive Susp)'], metric: 'under_investigation', dim: 'total' },
  { row: 17, labels: ['Warning double offense'], metric: 'warning', dim: 'double' },
  { row: 18, labels: ['Warning triple offense'], metric: 'warning', dim: 'triple' },
  { row: 19, labels: ['TOTAL'], skip: 'derived — sum of the discipline block' },

  { row: 20, labels: ['Human Resources', 'Applicants', 'Applied'], metric: 'hr_applied', dim: '' },
  { row: 21, labels: ['Passed'], metric: 'hr_passed', dim: '' },
  { row: 22, labels: ['Failed'], metric: 'hr_failed', dim: '' },
  { row: 23, labels: ['Backout'], metric: 'hr_backout', dim: '' },
  { row: 24, labels: ['Referrals (How many were referrals)'], metric: 'hr_referrals', dim: '' },
  { row: 25, labels: ['201 Files In Process (1 Month Max before backout)'], metric: 'hr_201_in_process', dim: '' },
  { row: 26, labels: ['Backout from Application'], metric: 'hr_backout_application', dim: '' },
  { row: 27, labels: ['Completed 201 Files / Forwarded to Depo'], metric: 'hr_forwarded', dim: '' },

  { row: 28, labels: ['Depo - \nPart 1 Demand', 'Lacking Relievers', 'Metro Manila', 'UP Hub'], metric: 'lacking_relievers_4_1', dim: 'mm_up_hub' },
  { row: 29, labels: ['Eton Centris'], metric: 'lacking_relievers_4_1', dim: 'mm_eton' },
  { row: 30, labels: ['Accenture'], metric: 'lacking_relievers_4_1', dim: 'mm_accenture' },
  { row: 31, labels: ['McDo NCR'], metric: 'lacking_relievers_4_1', dim: 'mm_mcdo_ncr' },
  { row: 32, labels: ['Others'], metric: 'lacking_relievers_4_1', dim: 'mm_others' },
  { row: 33, labels: ['SUB TOTAL'], skip: 'derived — Metro Manila subtotal' },
  { row: 34, labels: ['Province', 'Cavite'], metric: 'lacking_relievers_4_1', dim: 'prov_cavite' },
  { row: 35, labels: ['Pililia'], metric: 'lacking_relievers_4_1', dim: 'prov_pililia' },
  { row: 36, labels: ['Mcdo Region 3'], metric: 'lacking_relievers_4_1', dim: 'prov_mcdo_r3' },
  { row: 37, labels: ['Others'], metric: 'lacking_relievers_4_1', dim: 'prov_others' },
  { row: 38, labels: ['SUB TOTAL'], skip: 'derived — Province subtotal' },
  { row: 39, labels: ['Total Lacking Relievers (4:1)'], metric: 'lacking_relievers_4_1', dim: 'total' },
  { row: 40, labels: ['Total Lacking Relievers (6:1)'], metric: 'lacking_relievers_6_1', dim: 'total' },
  { row: 41, labels: ['Net Lacking Relievers (Minus Gds on Training)'], skip: 'derived — sheet-only adjustment of row 39' },
  { row: 42, labels: ['Gds w/out day off (4:1)'], metric: 'gds_without_dayoff_4_1', dim: '' },

  { row: 43, labels: ['Depo - \nPart 2 Temporary Out', 'Training'], metric: 'temporary_out', dim: 'trg' },
  { row: 44, labels: ['201 Leave'], metric: 'temporary_out', dim: '201' },
  { row: 45, labels: ['Suspended'], metric: 'temporary_out', dim: 'susp' },
  { row: 46, labels: ['Interview'], metric: 'temporary_out', dim: 'int' },
  { row: 47, labels: ['OJT'], metric: 'temporary_out', dim: 'ojt' },
  { row: 48, labels: ['SL'], metric: 'temporary_out', dim: 'sl' },
  { row: 49, labels: ['EL'], metric: 'temporary_out', dim: 'el' },
  { row: 50, labels: ['VL'], metric: 'temporary_out', dim: 'vl' },
  { row: 51, labels: ['Total Temporary Out'], metric: 'temporary_out', dim: 'total' },

  { row: 52, labels: ['Depo - \nPart 3 Guard Movement', 'BACK OUT', 'from Interview'], metric: 'backout', dim: 'interview' },
  { row: 53, labels: ['from OJT'], metric: 'backout', dim: 'ojt' },
  { row: 54, labels: ['Total Backout'], metric: 'backout', dim: 'total' },

  // Depo Part 3 IN. Sheet dims use the app's employee-status vocabulary where
  // the mapping is unambiguous, and sheet-specific dims where it is not — the
  // coverage registry warns that only the `total` line compares across eras.
  { row: 55, labels: ['IN', 'Resigned and Re-Apply (Deployed)'], metric: 'movement_in', dim: 'resigned' },
  { row: 56, labels: ['New Guards (Deployed)'], metric: 'movement_in', dim: 'new_guard' },
  { row: 57, labels: ['Leave', 'EL'], metric: 'movement_in', dim: 'on_emergency_leave' },
  { row: 58, labels: ['SL'], metric: 'movement_in', dim: 'on_sick_leave' },
  { row: 59, labels: ['Paternity'], metric: 'movement_in', dim: 'on_paternity_leave' },
  { row: 60, labels: ['Maternity'], metric: 'movement_in', dim: 'on_maternity_leave' },
  { row: 61, labels: ['Educational'], metric: 'movement_in', dim: 'educational_leave' },
  { row: 62, labels: ['VL'], metric: 'movement_in', dim: 'on_vacation_leave' },
  { row: 63, labels: ['201 (Expired License)'], metric: 'movement_in', dim: '201_leave' },
  { row: 64, labels: ['Training Leave'], metric: 'movement_in', dim: 'on_training_leave' },
  { row: 65, labels: ['Suspension', '5.0'], metric: 'movement_in', dim: 'suspended_5d' },
  { row: 66, labels: ['10.0'], metric: 'movement_in', dim: 'suspended_10d' },
  { row: 67, labels: ['15.0'], metric: 'movement_in', dim: 'suspended_15d' },
  { row: 68, labels: ['Deferred'], metric: 'movement_in', dim: 'suspended_deferred' },
  { row: 69, labels: ['RTB (No Case - Returned to Duty after Recall)'], metric: 'movement_in', dim: 'rtb_no_case' },
  { row: 70, labels: ['RTB Transfer'], metric: 'movement_in', dim: 'rtb_transfer' },
  { row: 71, labels: ['TOTAL IN'], metric: 'movement_in', dim: 'total' },

  { row: 72, labels: ['OUT', 'Leave', 'EL'], metric: 'movement_out', dim: 'on_emergency_leave' },
  { row: 73, labels: ['SL'], metric: 'movement_out', dim: 'on_sick_leave' },
  { row: 74, labels: ['Paternity'], metric: 'movement_out', dim: 'on_paternity_leave' },
  { row: 75, labels: ['Maternity'], metric: 'movement_out', dim: 'on_maternity_leave' },
  { row: 76, labels: ['Educ'], metric: 'movement_out', dim: 'educational_leave' },
  { row: 77, labels: ['VL'], metric: 'movement_out', dim: 'on_vacation_leave' },
  { row: 78, labels: ['201 (Expired License)'], metric: 'movement_out', dim: '201_leave' },
  { row: 79, labels: ['Training Leave'], metric: 'movement_out', dim: 'on_training_leave' },
  { row: 80, labels: ['RTB (For Discipline - Resign, Dismiss, Susp, Transfer Etc)'], metric: 'movement_out', dim: 'rtb_discipline' },
  { row: 81, labels: ['AWOL'], metric: 'movement_out', dim: 'awol' },
  { row: 82, labels: ['Deceased'], metric: 'movement_out', dim: 'deceased' },
  { row: 83, labels: ['TOTAL OUT'], metric: 'movement_out', dim: 'total' },
  { row: 84, labels: ['NET MOVEMENT'], skip: 'derived — TOTAL IN minus TOTAL OUT' },

  { row: 85, labels: ['Depo - \nPart 4\nTotal Guard Balance', 'A.', 'Regular Guards'], skip: 'Depo Part 4 is dead — every Jan–Apr cell is 0' },
  { row: 86, labels: ['B.', 'Reliever Guards'], skip: 'Depo Part 4 is dead' },
  { row: 87, labels: ['C.', 'Total Guards'], skip: 'Depo Part 4 is dead' },
  { row: 88, labels: ['D.', 'Increase / Decrease of Guards'], skip: 'Depo Part 4 is dead' },
  { row: 89, labels: ['E.', '4:1 Reliever Balancing'], skip: 'Depo Part 4 is dead' },
  { row: 90, labels: ['CURRENT GUARD BALANCE'], skip: 'Depo Part 4 is dead' },

  { row: 91, labels: ['Beyond 12 Hrs Duty', 'Client Extension Request'], skip: 'superseded by the Additional Depo Metrics block (row 144); blank in Jan–Apr' },
  { row: 92, labels: ['Minimum (Less than 4 Hrs)'], metric: 'beyond_12h', dim: 'le4h' },
  { row: 93, labels: ['Hazard (More than 4 Hrs)'], metric: 'beyond_12h', dim: 'gt4h' },
  { row: 94, labels: ['MANHOUR', 'No in/out'], metric: 'biometric_violation', dim: 'no_in_out' },
  { row: 95, labels: ['Tardiness Gd Mounting'], metric: 'biometric_violation', dim: 'tardiness_mounting' },
  { row: 96, labels: ['Tardiness Official duty'], metric: 'biometric_violation', dim: 'tardiness_official' },
  { row: 97, labels: ['Unmanned Post'], skip: 'superseded by the Additional Depo Metrics block (rows 145–146); blank in Jan–Apr' },
  { row: 98,  labels: ['Accessibility Categories', 'A'], metric: 'accessibility_category', dim: 'a' },
  { row: 99,  labels: ['B'], metric: 'accessibility_category', dim: 'b' },
  { row: 100, labels: ['C'], metric: 'accessibility_category', dim: 'c' },
  { row: 101, labels: ['D'], metric: 'accessibility_category', dim: 'd' },
  { row: 102, labels: ['E'], metric: 'accessibility_category', dim: 'e' },
  { row: 103, labels: ['F'], metric: 'accessibility_category', dim: 'f' },
  { row: 104, labels: ['TOTAL'], skip: 'derived — sum of accessibility A–F (all zero in Jan–Apr)' },
  { row: 105, labels: ['TOTAL HAZARDS'], skip: 'derived' },
  { row: 106, labels: ['Deployment - \nPart 5 Net Movement'], skip: 'derived — blank in Jan–Apr' },

  // CRITICAL SUMMARY — re-derivations, all skipped except the one noted.
  { row: 107, labels: ['CRITICAL SUMMARY\nTEXT REPORTS', 'HR', 'Applied Applicants'], skip: 'Critical Summary re-derivation of row 20' },
  { row: 108, labels: ['Passed Applicants'], skip: 'Critical Summary re-derivation of row 21' },
  { row: 109, labels: ['Forwarded to Pre-Deployment'], skip: 'Critical Summary re-derivation of row 27' },
  { row: 110, labels: ['Referred Applicants'], skip: 'Critical Summary re-derivation of row 24' },
  { row: 111, labels: ['Depo \n(New Format)', 'Client Demand (IDOF)'], skip: 'Critical Summary re-derivation' },
  { row: 112, labels: ['Temporary Out'], skip: 'Critical Summary re-derivation of row 51' },
  { row: 113, labels: ['Back to Duty'], skip: 'Critical Summary re-derivation' },
  { row: 114, labels: ['New Deployed (Includes Deployed Reapply)'], skip: 'Critical Summary re-derivation' },
  { row: 115, labels: ['Deployment Demand'], skip: 'Critical Summary re-derivation' },
  { row: 116, labels: ['Beyond 12 Hours (Hazard)'], skip: 'Critical Summary re-derivation of row 143' },
  { row: 117, labels: ['Beyond 12 Hours (Client Request)'], skip: 'Critical Summary re-derivation of row 144' },
  { row: 118, labels: ['Unmanned Post'], skip: 'Critical Summary re-derivation of row 145' },
  // THE ONE EXCEPTION: rows 5 (Desirable) and 6 (Undesirable) are blank on days
  // with no resignations, so neither carries the day's real zero. This row does
  // — it is the only encoded resigned TOTAL. Verified equal to row 5 on every
  // day row 5 is filled, and 0 where row 5 is blank.
  { row: 119, labels: ['Discipline', 'Resigned'], metric: 'resigned', dim: 'total' },
  { row: 120, labels: ['Dismissed'], skip: 'Critical Summary — identical to row 7' },
  { row: 121, labels: ['AWOL Permanent (4th AWOL notice letter)'], skip: 'Critical Summary — identical to row 11' },
  { row: 122, labels: ['Total Permanent Out'], skip: 'derived' },
  { row: 123, labels: ['FORWARDED TO DEPO -  ACTUAL DEPLOYED'], skip: 'derived' },
  { row: 124, labels: ['NEW GUARD DEPLOYED - PERMANENT OUT'], skip: 'derived' },

  // DAILY DATA — a second full re-derivation block.
  { row: 125, labels: ['DAILY DATA', 'HR', 'Forwarded by HR to Pre-Deployment'], skip: 'DAILY DATA re-derivation' },
  { row: 126, labels: ['Depo \n(New Format)', 'Demand (6:1)'], skip: 'DAILY DATA re-derivation' },
  { row: 127, labels: ['Deployed New & Reapply Guards'], skip: 'DAILY DATA re-derivation' },
  { row: 128, labels: ['Back to Duty'], skip: 'DAILY DATA re-derivation' },
  { row: 129, labels: ['Temporary Out'], skip: 'DAILY DATA re-derivation' },
  { row: 130, labels: ['Permanent Client Demand (IDOF)'], skip: 'DAILY DATA re-derivation' },
  { row: 131, labels: ['Discipline', 'Resigned'], skip: 'DAILY DATA re-derivation' },
  { row: 132, labels: ['Dismissed'], skip: 'DAILY DATA re-derivation' },
  { row: 133, labels: ['AWOL Permanent (4th AWOL notice letter)'], skip: 'DAILY DATA re-derivation' },
  { row: 134, labels: ['Total Permanent Out'], skip: 'DAILY DATA re-derivation' },
  { row: 135, labels: ['NET MOVEMENT'], skip: 'DAILY DATA re-derivation' },
  { row: 136, labels: ['Deployed New gds \n+/- Client Perma Idof \n= Net Movement', 'Deployed New & Reapply Guards'], skip: 'net-movement working block' },
  { row: 137, labels: ['Total Permanent Out'], skip: 'net-movement working block' },
  { row: 138, labels: ['Permanent Client Demand (IDOF)'], skip: 'net-movement working block' },
  { row: 139, labels: ['NET MOVEMENT'], skip: 'net-movement working block' },
  { row: 140, labels: ['NET Movement \n+ Back to Duty \n- Temporary Out \n= Net Movement', 'Back to Duty'], skip: 'net-movement working block' },
  { row: 141, labels: ['Temporary Out'], skip: 'net-movement working block' },
  { row: 142, labels: ['GROSS MOVEMENT'], skip: 'net-movement working block' },

  // Additional Depo Metrics — the LIVE encoding for beyond-12h and unmanned.
  // 'Hazard (EL/SL/Etc)' means the relief never arrived, which is exactly the
  // app-side `hazard` proxy (relief_arrived = false).
  { row: 143, labels: ['Additional Depo Metrics', 'Beyond 12 Hrs', 'Hazard (EL/SL/Etc)'], metric: 'beyond_12h', dim: 'hazard' },
  { row: 144, labels: ['Client Request / Augmentation'], metric: 'beyond_12h', dim: 'client_request' },
  { row: 145, labels: ['Unmanned Post', 'Total'], metric: 'unmanned_post', dim: 'total_post' },
  { row: 146, labels: ['Partial'], metric: 'unmanned_post', dim: 'partial' },
  { row: 147, labels: ['Lacking Relievers'], skip: 'identical to row 39' },

  // Barracks occupancy is encoded LATE — the sheet's only entries are
  // 2026-07-08 → 2026-08-13 (per-occupant 1s), entirely AFTER the Jan–Apr
  // window every other row uses, and the app never tracks it. `late: true`
  // routes these rows to the separate late-window migration instead of the
  // main Jan–Apr one (where they contributed zero rows — the "3 metrics
  // with zero rows" finding of 2026-08-18).
  { row: 148, labels: ['Makati Barracks \n\nDaily Occupancy \nText Report', 'Room 1, 2, 3, 4', 'Vorlish (DS)Kebrun'], metric: 'barracks_occupancy', dim: 'room_1234_ds', late: true },
  { row: 149, labels: ['Ebrunta (NS)'], metric: 'barracks_occupancy', dim: 'room_1234_ns', late: true },
  { row: 150, labels: ['Room 1, 5, 6, 7', 'Pivelk (DS)'], metric: 'barracks_occupancy', dim: 'room_1567_ds', late: true },
  { row: 151, labels: ['Agrel (NS)'], metric: 'barracks_occupancy', dim: 'room_1567_ns', late: true },
]

/** Rows 0–4 are the header block (MONTH / Week # / Week / Date / Day). */
const HEADER_ROWS = 5
const DATE_ROW = 3
const WEEKDAY_ROW = 4
/** Labels live in columns 0–4; day columns start at 5. */
const FIRST_DATA_COL = 5

// ---------------------------------------------------------------------------

/** Minimal RFC-4180 CSV reader — the export contains quoted cells with embedded
 *  newlines (the merged section headers), so a split-on-comma will not do. */
export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else { quoted = false }
      } else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (c !== '\r') field += c
  }
  if (field.length || row.length) { row.push(field); rows.push(row) }
  return rows
}

const WEEKDAY = ['SU', 'M', 'T', 'W', 'TH', 'F', 'SA']

/**
 * Resolve each data column to a calendar date.
 *
 * The Date row holds only the day-of-month, so the month is recovered by
 * rollover: a value lower than its predecessor means a new month started.
 * Columns with a blank Date cell are gaps in the sheet, not dates, and are
 * dropped. The result is asserted to be strictly increasing, to start on
 * Fri 2 Jan 2026, to contain no weekend, and to agree with every weekday
 * letter the sheet does encode.
 */
export function resolveDateColumns(rows) {
  const dateRow = rows[DATE_ROW] ?? []
  const weekdayRow = rows[WEEKDAY_ROW] ?? []
  const width = Math.max(...rows.map((r) => r.length))

  const cols = []
  let month = 1
  let prevDay = 0
  for (let c = FIRST_DATA_COL; c < width; c++) {
    const raw = (dateRow[c] ?? '').trim()
    if (raw === '') continue
    const dayNum = Math.round(Number(raw))
    if (!Number.isFinite(dayNum) || dayNum < 1 || dayNum > 31) {
      throw new Error(`Date row: column ${c} holds "${raw}", which is not a day of the month`)
    }
    if (dayNum < prevDay) month++
    if (month > 12) throw new Error(`Date row: rolled past December at column ${c}`)
    prevDay = dayNum
    const iso = `2026-${String(month).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`
    cols.push({ col: c, day: iso, sheetWeekday: (weekdayRow[c] ?? '').trim() })
  }

  if (cols.length === 0) throw new Error('Date row: no date columns found')
  if (cols[0].day !== FIRST_DAY) {
    throw new Error(`Encoding must start on ${FIRST_DAY} (Friday); got ${cols[0].day}`)
  }
  for (let i = 1; i < cols.length; i++) {
    if (cols[i].day <= cols[i - 1].day) {
      throw new Error(`Dates are not strictly increasing: ${cols[i - 1].day} then ${cols[i].day}`)
    }
  }
  for (const c of cols) {
    // Noon UTC so the weekday is stable regardless of the host timezone.
    const dow = WEEKDAY[new Date(`${c.day}T12:00:00Z`).getUTCDay()]
    if (dow === 'SA' || dow === 'SU') {
      throw new Error(`Resolved ${c.day} onto a weekend — the sheet encodes working days only`)
    }
    if (c.sheetWeekday && c.sheetWeekday !== dow) {
      throw new Error(`Weekday mismatch at ${c.day}: sheet says ${c.sheetWeekday}, calendar says ${dow}`)
    }
  }
  return cols
}

/** Assert every data row is either mapped or explicitly declared dead, and that
 *  the row still carries the labels the map was written against. */
function assertRowMap(rows) {
  const byRow = new Map(ROW_MAP.map((m) => [m.row, m]))
  const problems = []

  for (let r = HEADER_ROWS; r < rows.length; r++) {
    const labels = (rows[r] ?? []).slice(0, FIRST_DATA_COL).map((s) => (s ?? '').trim()).filter(Boolean)
    const entry = byRow.get(r)
    if (!entry) {
      problems.push(`row ${r} is not in ROW_MAP (labels: ${JSON.stringify(labels)})`)
      continue
    }
    const expected = JSON.stringify(entry.labels)
    const actual = JSON.stringify(labels)
    if (expected !== actual) {
      problems.push(`row ${r} labels moved — ROW_MAP expects ${expected}, sheet has ${actual}`)
    }
  }
  for (const m of ROW_MAP) {
    if (m.row >= rows.length) problems.push(`ROW_MAP references row ${m.row}, past the end of the sheet`)
  }
  if (problems.length) {
    throw new Error(`Sheet layout changed — fix ROW_MAP before regenerating:\n  ${problems.join('\n  ')}`)
  }
}

/**
 * One `deployment_stat_daily` row, minus the constant `source='sheet'`.
 * Declared so consumers (the vitest fixture test) get concrete types — the
 * ROW_MAP entries are a union of mapped and skipped rows, so without this the
 * inferred `metric_key`/`dim` widen to `string | undefined`.
 *
 * @typedef {{ day: string, metric_key: string, dim: string, value: number }} SheetStatRow
 */

/**
 * Parse the sheet into `deployment_stat_daily` rows for Jan 2 – Apr 30.
 * Blank and '#REF!' cells are skipped — a blank means "not encoded" and must
 * never become a zero.
 *
 * @param {string} csvText
 * @returns {{ rows: SheetStatRow[], warnings: string[],
 *             dateColumns: { col: number, day: string, sheetWeekday: string }[] }}
 */
export function parseSheet(csvText) {
  const grid = parseCsv(csvText)
  assertRowMap(grid)
  const dateColumns = resolveDateColumns(grid).filter(
    (c) => c.day >= FIRST_DAY && c.day <= LAST_DAY,
  )

  const rows = []
  const warnings = []
  for (const m of ROW_MAP) {
    if (m.skip || m.late) continue
    const line = grid[m.row] ?? []
    for (const c of dateColumns) {
      const raw = (line[c.col] ?? '').trim()
      if (raw === '') continue
      if (raw === '#REF!') {
        warnings.push(`${m.metric}/${m.dim} on ${c.day}: #REF! cell skipped`)
        continue
      }
      const value = Number(raw)
      if (!Number.isFinite(value)) {
        warnings.push(`${m.metric}/${m.dim} on ${c.day}: non-numeric "${raw}" skipped`)
        continue
      }
      rows.push({ day: c.day, metric_key: m.metric, dim: m.dim, value })
    }
  }

  rows.sort((a, b) =>
    a.day.localeCompare(b.day)
    || a.metric_key.localeCompare(b.metric_key)
    || a.dim.localeCompare(b.dim))
  return { rows, warnings, dateColumns }
}

/**
 * Parse the `late: true` rows (barracks occupancy) over every encoded day
 * AFTER the Jan–Apr window — the sheet only started encoding them in July.
 * Same blank/#REF! rules as parseSheet.
 *
 * @param {string} csvText
 * @returns {{ rows: SheetStatRow[], warnings: string[],
 *             dateColumns: { col: number, day: string, sheetWeekday: string }[] }}
 */
export function parseLateSheet(csvText) {
  const grid = parseCsv(csvText)
  assertRowMap(grid)
  const dateColumns = resolveDateColumns(grid).filter((c) => c.day > LAST_DAY)

  const rows = []
  const warnings = []
  for (const m of ROW_MAP) {
    if (!m.late) continue
    const line = grid[m.row] ?? []
    for (const c of dateColumns) {
      const raw = (line[c.col] ?? '').trim()
      if (raw === '') continue
      if (raw === '#REF!') {
        warnings.push(`${m.metric}/${m.dim} on ${c.day}: #REF! cell skipped`)
        continue
      }
      const value = Number(raw)
      if (!Number.isFinite(value)) {
        warnings.push(`${m.metric}/${m.dim} on ${c.day}: non-numeric "${raw}" skipped`)
        continue
      }
      rows.push({ day: c.day, metric_key: m.metric, dim: m.dim, value })
    }
  }

  rows.sort((a, b) =>
    a.day.localeCompare(b.day)
    || a.metric_key.localeCompare(b.metric_key)
    || a.dim.localeCompare(b.dim))
  return { rows, warnings, dateColumns }
}

// ---------------------------------------------------------------------------

const BATCH = 500

function toSql(rows) {
  const lit = (s) => `'${String(s).replace(/'/g, "''")}'`
  const chunks = []
  for (let i = 0; i < rows.length; i += BATCH) {
    const values = rows.slice(i, i + BATCH)
      .map((r) => `  (${lit(r.day)}::date, ${lit(r.metric_key)}, ${lit(r.dim)}, ${r.value}, 'sheet')`)
      .join(',\n')
    chunks.push(
      'INSERT INTO public.deployment_stat_daily (day, metric_key, dim, value, source) VALUES\n'
      + values
      + '\nON CONFLICT (day, metric_key, dim, source) DO NOTHING;',
    )
  }
  return chunks.join('\n\n')
}

function header(rows, dateColumns) {
  const metrics = [...new Set(rows.map((r) => r.metric_key))].sort()
  return `-- GENERATED FILE — do not hand-edit.
-- Regenerate with: node scripts/generate-sheet-stats-backfill.mjs
-- Source: scripts/fixtures/daily-report-sheet-2026.csv
--         ("Daily Report Computation - 2026", the sheet this page replaces)
--
-- The pre-app era of deployment_stat_daily: ${rows.length} rows, source='sheet',
-- covering ${dateColumns.length} working days from ${FIRST_DAY} to ${LAST_DAY}
-- across ${metrics.length} metrics:
--   ${metrics.join(', ')}
--
-- Static data with ON CONFLICT DO NOTHING, so it replays cleanly from an empty
-- database in e2e CI.
-- replay-ok: static INSERTs only — no prod-keyed ids, no assertions.
--
-- Blank sheet cells are NOT written. A blank means the day was never encoded,
-- and writing it as 0 would turn a gap into a real measurement.

`
}

function lateHeader(rows) {
  const days = [...new Set(rows.map((r) => r.day))].sort()
  const dims = [...new Set(rows.map((r) => r.dim))].sort()
  return `-- GENERATED FILE — do not hand-edit.
-- Regenerate with: node scripts/generate-sheet-stats-backfill.mjs
-- Source: scripts/fixtures/daily-report-sheet-2026.csv
--         ("Daily Report Computation - 2026", the sheet this page replaces)
--
-- Repair for the 2026-08-18 zero-row audit: barracks_occupancy is the one
-- "sheet-covered" metric that really was encoded — but only from
-- ${days[0]} to ${days[days.length - 1]}, entirely AFTER the Jan–Apr window the main
-- sheet backfill (20260817130000) covers, so that backfill correctly wrote
-- nothing for it. ${rows.length} rows across ${days.length} days, dims: ${dims.join(', ')}.
-- (The other two zero-row metrics — accessibility_category and hr_backout —
-- were NEVER filled in the sheet; their registry entries were corrected
-- instead of inventing data.)
--
-- EDITED 2026-10-14 (#1455): the four dim keys were renamed from the room
-- hosts' names to room-group + shift keys. Production was loaded with the
-- old keys and is renamed by 20261014120000; this file's text no longer
-- matches what was applied there.
--
-- Static data with ON CONFLICT DO NOTHING, so it replays cleanly from an
-- empty database in e2e CI and is idempotent against the live DB.
-- replay-ok: static INSERTs only — no prod-keyed ids, no assertions.

`
}

function main() {
  const dryRun = process.argv.includes('--dry-run')
  const csv = fs.readFileSync(CSV_PATH, 'utf8')
  const { rows, warnings, dateColumns } = parseSheet(csv)
  const late = parseLateSheet(csv)

  const byMetric = new Map()
  for (const r of rows) byMetric.set(r.metric_key, (byMetric.get(r.metric_key) ?? 0) + 1)

  console.log(`Parsed ${rows.length} rows over ${dateColumns.length} days `
    + `(${dateColumns[0]?.day} → ${dateColumns[dateColumns.length - 1]?.day})`)
  for (const [k, n] of [...byMetric].sort()) console.log(`  ${String(n).padStart(5)}  ${k}`)
  for (const w of warnings) console.log(`  warn: ${w}`)

  console.log(`Late window: ${late.rows.length} barracks rows `
    + `(${late.rows[0]?.day} → ${late.rows[late.rows.length - 1]?.day})`)
  for (const w of late.warnings) console.log(`  warn: ${w}`)

  if (dryRun) return
  fs.writeFileSync(MIGRATION_PATH, header(rows, dateColumns) + toSql(rows) + '\n')
  console.log(`\nWrote ${path.relative(ROOT, MIGRATION_PATH)}`)
  fs.writeFileSync(LATE_MIGRATION_PATH, lateHeader(late.rows) + toSql(late.rows) + '\n')
  console.log(`Wrote ${path.relative(ROOT, LATE_MIGRATION_PATH)}`)
}

if (import.meta.url === `file://${process.argv[1]}`) main()
