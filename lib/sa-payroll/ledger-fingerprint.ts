//
// Fingerprint of what the SA payroll engine COMPUTED for one (SA, period) —
// the LedgerSummary (duties, open duties, day-offs, cover-ups, activity spans,
// totals) plus the window. Stored at Submit, recomputed at every approve.
//
// WHY THE OUTPUT, NOT THE RAW ROWS OR THE INPUT: the loaders fetch a padded
// window ([start−1d, end+2d)) so boundary sound-offs pair correctly, but the
// engine clips every output to the Manila period. Hashing raw rows or the padded
// input would flag "changed after submit" whenever an SA files next-period work
// on the 16th/17th — pay unchanged, SA sent back for nothing. The output moves
// exactly when something that can change pay (or what the reviewer sees) moves:
// a pad-zone End that closes an in-period Start changes a duty, so it counts.
//
// Identity fields (sound-off ids on open duties, dtrEntryId, deepLink, a cover-up's scopeKey) are
// dropped: a delete-and-refile with identical content is not a change.
// Timestamps compare as epoch ms (PostgREST `+00:00` vs normalizer `Z`).
// Arrays are sorted canonically, so input order never matters.
//
// Pure: no clock, no I/O.
//
// Bump LEDGER_FINGERPRINT_VERSION whenever this canonical form OR the engine's
// output shape changes: a pending DMC stored under an older version is "not
// verifiable" and must be sent back and re-submitted (approval-check.ts).

import { createHash } from 'node:crypto'
import type { LedgerSummary } from './duty-ledger'

export const LEDGER_FINGERPRINT_VERSION = 1

const IDENTITY_KEYS = new Set(['id', 'dtrEntryId', 'deepLink', 'scopeKey'])
// Display-only markers for the "On duty now" view: pairableOpenIdx is a structural
// pointer at the last open Start, onDutyNow is clock-derived (on-duty-now.ts).
// Neither may move the fingerprint — identical with or without them, and never
// dependent on the wall clock.
const DISPLAY_ONLY_KEYS = new Set(['pairableOpenIdx', 'onDutyNow'])
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/

export function canon(v: unknown): unknown {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') {
    if (ISO_INSTANT.test(v)) {
      const t = Date.parse(v)
      return Number.isFinite(t) ? t : v
    }
    return v
  }
  if (Array.isArray(v)) {
    return v.map(canon).map((x) => JSON.stringify(x)).sort().map((s) => JSON.parse(s) as unknown)
  }
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      if (IDENTITY_KEYS.has(k) || DISPLAY_ONLY_KEYS.has(k)) continue
      out[k] = canon((v as Record<string, unknown>)[k])
    }
    return out
  }
  return v
}

export function canonicalLedger(args: { periodStart: string; periodEnd: string; summary: LedgerSummary }): string {
  return JSON.stringify([LEDGER_FINGERPRINT_VERSION, args.periodStart, args.periodEnd, canon(args.summary)])
}

export function fingerprintLedger(args: { periodStart: string; periodEnd: string; summary: LedgerSummary }): string {
  return createHash('sha256').update(canonicalLedger(args)).digest('hex')
}
