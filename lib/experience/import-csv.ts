// lib/experience/import-csv.ts
// Pure parse/normalize for the prior-employment date import
// (Missing-date backfill page). Format, one line per employment:
//   prior_code,start_date,end_date[,exit_reason][,note]
// Dates YYYY-MM-DD. exit_reason optional — blank or 'unknown_legacy' means
// "leave the marker's reason unchanged"; 'backout' is rejected outright
// (a dated back-out contradicts the never-served ruling, constants.ts).
// Only syntax-level checks here — existence/already-dated/date-window rules
// run server-side against the worklist (actions.ts).
import { DATABLE_EXIT_REASONS } from './constants'

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export type ImportCsvRow = {
  line: number
  code: string
  start: string
  end: string
  /** Normalized reason to WRITE, or null = leave unchanged. */
  exitReason: string | null
  note: string | null
}
export type ImportCsvError = { line: number; message: string }

export function parsePriorEmploymentCsv(text: string): { rows: ImportCsvRow[]; errors: ImportCsvError[] } {
  const rows: ImportCsvRow[] = []
  const errors: ImportCsvError[] = []
  const seen = new Set<string>()

  const lines = text.split(/\r?\n/)
  lines.forEach((raw, idx) => {
    const line = idx + 1
    const trimmed = raw.trim()
    if (!trimmed) return
    const cells = trimmed.split(',').map(c => c.trim())
    // Header line: tolerate the documented header verbatim.
    if (line === 1 && cells[0].toLowerCase() === 'prior_code') return

    const [code, start, end, reasonRaw = '', ...noteParts] = cells
    const note = noteParts.join(',').trim() || null
    if (!code || !start || !end) {
      errors.push({ line, message: 'Need at least prior_code, start_date, end_date' })
      return
    }
    if (!ISO_DATE_RE.test(start) || !ISO_DATE_RE.test(end)) {
      errors.push({ line, message: 'Dates must be YYYY-MM-DD' })
      return
    }
    const reason = reasonRaw.toLowerCase()
    if (reason === 'backout') {
      errors.push({ line, message: 'Back-out employments cannot be dated — the guard never reported for duty' })
      return
    }
    let exitReason: string | null = null
    if (reason && reason !== 'unknown_legacy') {
      if (!(DATABLE_EXIT_REASONS as string[]).includes(reason)) {
        errors.push({ line, message: `Unknown exit reason "${reasonRaw}" — use ${DATABLE_EXIT_REASONS.join(', ')}, or leave blank` })
        return
      }
      exitReason = reason
    }
    if (seen.has(code)) {
      errors.push({ line, message: `Duplicate code ${code} in this file` })
      return
    }
    seen.add(code)
    rows.push({ line, code, start, end, exitReason, note })
  })
  return { rows, errors }
}
