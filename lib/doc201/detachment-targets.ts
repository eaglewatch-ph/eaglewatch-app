// lib/doc201/detachment-targets.ts
//
// Pure shaping + CSV round-trip for the per-detachment 201 backlog targets
// (§3e item 2). No Supabase, no React, no clock — vitest-covered.
//
// The distance math is NOT reimplemented here: a per-detachment target folds
// against a measured figure through `foldTargetAgainst` in backlog-target.ts,
// exactly like the company-wide one. Two folds would be two places for
// "met / overdue / tracking" to disagree.

import {
  DOC201_BACKLOG_TARGET_MAX, isMonthKey, parseTargetValue,
  type Doc201BacklogTarget,
} from './backlog-target'

export interface Doc201DetachmentTargetRow {
  detachmentId: string
  value: number
  month: string
  updatedAt: string | null
}

/** Raw table row → resolved target, or null when it is malformed. The DB has
 *  CHECK constraints for both, but a reader must never render a value it
 *  cannot vouch for. */
export function resolveDetachmentTargetRow(
  row: { detachment_id?: string | null; target_value?: unknown; target_month?: unknown; updated_at?: string | null } | null | undefined,
): Doc201DetachmentTargetRow | null {
  if (!row?.detachment_id) return null
  const value = parseTargetValue(row.target_value as string | number | null)
  const month = typeof row.target_month === 'string' ? row.target_month : null
  if (value == null || !isMonthKey(month)) return null
  return { detachmentId: row.detachment_id, value, month: month as string, updatedAt: row.updated_at ?? null }
}

/** Map keyed by detachment id, ready for O(1) lookup while rendering ~244
 *  ranked rows. */
export function indexDetachmentTargets(
  rows: readonly unknown[] | null | undefined,
): Map<string, Doc201DetachmentTargetRow> {
  const out = new Map<string, Doc201DetachmentTargetRow>()
  for (const raw of rows ?? []) {
    const t = resolveDetachmentTargetRow(raw as Parameters<typeof resolveDetachmentTargetRow>[0])
    if (t) out.set(t.detachmentId, t)
  }
  return out
}

/** Adapt a per-detachment row to the shared `Doc201BacklogTarget` shape so it
 *  can go through `foldTargetAgainst` / `backlogTargetStatus` unchanged. */
export function asBacklogTarget(row: Doc201DetachmentTargetRow | null | undefined): Doc201BacklogTarget | null {
  return row ? { kind: 'backlog', value: row.value, month: row.month } : null
}

/**
 * Distance to target, signed the same way `BacklogTargetStatus.gap` is:
 * positive = still above target. `null` when the detachment has no target.
 *
 * This is what the ranked league table sorts by when the owner asks "who is
 * furthest from where I said they should be" — which is the actual reason to
 * want per-detachment targets at all. A site with 900 expired and a 900 target
 * is on plan; a site with 120 and a 40 target is not.
 */
export function distanceToTarget(
  backlog: number,
  target: Doc201DetachmentTargetRow | null | undefined,
): number | null {
  return target ? backlog - target.value : null
}

/* ───────────────────────── bulk seeding ───────────────────────── */

/** Percentage presets the seed control offers. "Cut the backlog by X%" reads
 *  as an instruction; "set the target to 70% of current" reads as arithmetic,
 *  so the UI asks for the CUT and this converts. */
export const DOC201_SEED_CUT_PRESETS = [10, 25, 50, 75] as const

export interface SeedTargetInput {
  detachmentId: string
  /** Current expired backlog at this site. */
  backlog: number
}

export interface SeededTarget {
  detachmentId: string
  value: number
  month: string
}

/**
 * "Cut every site's backlog by N% by <month>" → one target per site.
 *
 * Rounds DOWN (`floor`), deliberately: a target is a ceiling the site must get
 * under, and rounding up would hand back a fraction of the cut the owner asked
 * for. Sites with zero backlog are skipped rather than given a target of 0 —
 * a 0 target on a clean site is a permanent "met" row that adds noise to the
 * league table without ever being actionable.
 *
 * Returns [] for an out-of-range percentage or a malformed month rather than
 * silently clamping: this writes ~244 rows and a wrong input should fail at the
 * form, not land.
 */
export function seedTargetsFromBacklog(
  sites: readonly SeedTargetInput[],
  cutPercent: number,
  month: string,
): SeededTarget[] {
  if (!Number.isFinite(cutPercent) || cutPercent <= 0 || cutPercent >= 100) return []
  if (!isMonthKey(month)) return []
  const keep = (100 - cutPercent) / 100
  const out: SeededTarget[] = []
  for (const s of sites) {
    if (!s.detachmentId || !Number.isFinite(s.backlog) || s.backlog <= 0) continue
    const value = Math.min(DOC201_BACKLOG_TARGET_MAX, Math.max(0, Math.floor(s.backlog * keep)))
    out.push({ detachmentId: s.detachmentId, value, month })
  }
  return out
}

/* ───────────────────────── CSV round-trip ───────────────────────── */

export interface ParsedTargetCsv {
  rows: SeededTarget[]
  /** 1-based line numbers that could not be read, with why. The importer shows
   *  these instead of silently dropping them — a half-applied bulk edit the
   *  owner cannot see is worse than a rejected one. */
  errors: { line: number; reason: string }[]
}

/** Split one CSV line, honouring double-quoted fields (detachment names carry
 *  commas — "McDonald's Ayala, North Exchange"). Minimal on purpose: this
 *  parses OUR OWN export coming back, not arbitrary spreadsheets. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++ } else quoted = false
      } else cur += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { out.push(cur); cur = '' }
    else cur += ch
  }
  out.push(cur)
  return out.map((s) => s.trim())
}

/**
 * Parse a pasted CSV back into targets.
 *
 * Expects the columns the export writes, matched BY HEADER NAME rather than by
 * position, so a spreadsheet that reordered or added columns still imports.
 * Required: a detachment-id column and a target column. The month column is
 * optional — when absent, `fallbackMonth` applies to every row, which is what
 * makes "paste a column of numbers" work.
 *
 * ⚠️ A `'`-prefixed cell is unquoted first. Our own CSV escaper prefixes a
 * leading `+`/`-` with a text marker to defuse formula injection, and Excel
 * writes that quote back out on save — so a round-tripped negative would
 * otherwise fail to parse as a number.
 */
export function parseTargetCsv(
  text: string,
  fallbackMonth: string,
): ParsedTargetCsv {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const errors: ParsedTargetCsv['errors'] = []
  if (lines.length === 0) return { rows: [], errors: [{ line: 1, reason: 'Nothing to import.' }] }

  const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/^﻿/, ''))
  const idCol = header.findIndex((h) => h === 'detachment id' || h === 'detachment_id' || h === 'id')
  const targetCol = header.findIndex((h) => h.startsWith('target') && !h.includes('month'))
  const monthCol = header.findIndex((h) => h.includes('month'))
  if (idCol === -1 || targetCol === -1) {
    return {
      rows: [],
      errors: [{ line: 1, reason: 'Header must contain a "Detachment ID" column and a "Target" column.' }],
    }
  }

  const seen = new Set<string>()
  const rows: SeededTarget[] = []
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i])
    const id = unquoteCell(cells[idCol] ?? '')
    if (!id) continue // a blank row is not an error
    const rawTarget = unquoteCell(cells[targetCol] ?? '')
    if (rawTarget === '') continue // no target on this row = leave it alone
    const value = parseTargetValue(rawTarget)
    if (value == null) {
      errors.push({ line: i + 1, reason: `"${rawTarget}" is not a whole number between 0 and ${DOC201_BACKLOG_TARGET_MAX.toLocaleString('en-PH')}.` })
      continue
    }
    const month = monthCol === -1 ? fallbackMonth : (unquoteCell(cells[monthCol] ?? '') || fallbackMonth)
    if (!isMonthKey(month)) {
      errors.push({ line: i + 1, reason: `"${month}" is not a YYYY-MM month.` })
      continue
    }
    if (seen.has(id)) {
      errors.push({ line: i + 1, reason: 'Duplicate detachment — only the first row for it is applied.' })
      continue
    }
    seen.add(id)
    rows.push({ detachmentId: id, value, month })
  }
  return { rows, errors }
}

/** Strip the leading text-marker quote our CSV escaper adds to a `+`/`-`
 *  leading cell (and that Excel writes back on save). */
function unquoteCell(raw: string): string {
  const s = raw.trim()
  return s.startsWith("'") ? s.slice(1).trim() : s
}
