// lib/detachments/termination.ts
//
// Pure rules + copy for store terminations (spec docs/superpowers/specs/2026-10-07-termination-date-guard-design.md).
// The database trigger is the final word; these give early, friendly answers and map DB errors to copy.
// `today` is always passed in (PHT day from todayPHT() / useToday()) — never computed here.

import { POOL_DB_TEXTS } from './pool-copy'
import { UUID_RE } from '@/lib/uuid'

export const TERMINATION_COPY = {
  needDate: "Set a termination date (the store's last day served).",
  notReal: 'The termination date must be a real date.',
  future: "The termination date can't be after today.",
  beforeStart: "The termination date can't be before the store's start date.",
  activeDated: "An active store can't have a termination date.",
  cantClear: "A termination date can't be erased — correct it instead.",
  useReactivate: 'Use Reactivate to say whether the termination was a mistake or the store reopened.',
  reopenNotReal: 'The reopening date must be a real date.',
  reopenFuture: "The reopening date can't be after today.",
  reopenAfterEnd: "The reopening date must be after the store's termination date.",
  adminsOnly: "Only admins can change a store's status or termination date.",
  stale: 'This store was changed since — reload and try again.',
  undoGone: 'This change can no longer be undone.',
  undoExpired: 'This undo has expired.',
  generic: "Could not change the store's status. Try again.",
} as const

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** A real calendar day in YYYY-MM-DD (rejects 2026-02-30, 2026-13-01 and 'infinity'; never throws). */
export function isRealDate(d: string): boolean {
  if (!DATE_RE.test(d)) return false
  const t = Date.parse(`${d}T12:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d
}

export function validateTerminationDate(
  endDate: string | null | undefined,
  opts: {
    today: string
    startDate?: string | null
    /**
     * The date was NOT edited (a legacy store whose stored date is already past today's judgement, e.g. a
     * start-date-only edit). The DB trigger only judges "after today" when end_date changes, so neither do we.
     */
    unchanged?: boolean
  },
): string | null {
  if (!endDate) return TERMINATION_COPY.needDate
  if (!isRealDate(endDate)) return TERMINATION_COPY.notReal
  if (endDate > opts.today && !opts.unchanged) return TERMINATION_COPY.future
  if (opts.startDate && endDate < opts.startDate) return TERMINATION_COPY.beforeStart
  return null
}

export type ReopenChoice = { kind: 'mistake' } | { kind: 'reopened'; on: string }

export function validateReopen(choice: ReopenChoice | null | undefined, opts: { endDate: string; today: string }): string | null {
  if (!choice) return TERMINATION_COPY.useReactivate
  if (choice.kind === 'mistake') return null
  if (!isRealDate(choice.on)) return TERMINATION_COPY.reopenNotReal
  if (choice.on > opts.today) return TERMINATION_COPY.reopenFuture
  if (choice.on <= opts.endDate) return TERMINATION_COPY.reopenAfterEnd
  return null
}

export function reopenRpcArgs(choice: ReopenChoice | null | undefined): { p_reopen: 'mistake' | 'reopened' | null; p_reopened_on: string | null } {
  if (!choice) return { p_reopen: null, p_reopened_on: null }
  return choice.kind === 'mistake' ? { p_reopen: 'mistake', p_reopened_on: null } : { p_reopen: 'reopened', p_reopened_on: choice.on }
}

const KNOWN_DB_TEXTS: ReadonlySet<string> = new Set<string>([
  ...Object.values(TERMINATION_COPY),
  // Main/sub-detachment integrity trigger messages (20261012120000_sub_detachments_schema.sql).
  ...POOL_DB_TEXTS,
  'Store not found.',
  'Too many stores (max 2000).',
  "An undo can't be undone.",
  'A reopening needs its date (and only a reopening has one).',
  'Reopen options apply only when reactivating.',
  'A termination date applies only when terminating.',
])
const KNOWN_DB_PREFIXES = ['Invalid store status: ', 'Invalid reactivation choice: ']
// Store names are free text, so this one is matched by shape, not by word.
const START_AFTER_RE = /^\d+ store\(s\) start after \d{4}-\d{2}-\d{2}: .+ — pick a later termination date\.$/

/**
 * Our trigger/RPC messages are user copy; anything raw from Postgres is not.
 * ALLOWLIST: only text we wrote passes through, everything else becomes the generic copy.
 */
export function mapTerminationDbError(err: { code?: string | null; message?: string | null } | null | undefined): string {
  const msg = err?.message ?? ''
  if (msg.includes('detachments_active_has_no_end_date')) return TERMINATION_COPY.activeDated
  if (!msg) return TERMINATION_COPY.generic
  if (KNOWN_DB_TEXTS.has(msg)) return msg
  if (KNOWN_DB_PREFIXES.some((p) => msg.startsWith(p))) return msg
  if (START_AFTER_RE.test(msg)) return msg
  return TERMINATION_COPY.generic
}

export function makeStatusUndoToken(batchId: string): string {
  return JSON.stringify({ __kind: 'status', batchId })
}
export function parseStatusUndoToken(token: string): string | null {
  try {
    const t = JSON.parse(token) as { __kind?: unknown; batchId?: unknown } | null
    return t && t.__kind === 'status' && typeof t.batchId === 'string' && UUID_RE.test(t.batchId) ? t.batchId : null
  } catch {
    return null
  }
}

export type LifecycleRow = { id: string; name: string | null; status: string; start_date: string | null; end_date: string | null }

/**
 * Per-row problems a Data Completeness patch of start_date / end_date would hit (mirrors the trigger).
 * Callers OMIT a key they are not changing — never pass it as undefined: a key that is present means "set it" (null = clear).
 */
export function lifecyclePatchProblems(
  rows: LifecycleRow[],
  patch: { start_date?: string | null; end_date?: string | null },
  today: string,
): { name: string; reason: string }[] {
  const out: { name: string; reason: string }[] = []
  const hasEnd = 'end_date' in patch
  const hasStart = 'start_date' in patch
  for (const r of rows) {
    const name = r.name ?? r.id
    const end = hasEnd ? (patch.end_date ?? null) : r.end_date
    const start = hasStart ? (patch.start_date ?? null) : r.start_date
    if (hasEnd && end && r.status !== 'terminated') { out.push({ name, reason: TERMINATION_COPY.activeDated }); continue }
    if (hasEnd && !end && r.end_date) { out.push({ name, reason: TERMINATION_COPY.cantClear }); continue }
    if (hasEnd && end && end !== r.end_date && !isRealDate(end)) { out.push({ name, reason: TERMINATION_COPY.notReal }); continue }
    if (hasEnd && end && end !== r.end_date && end > today) { out.push({ name, reason: TERMINATION_COPY.future }); continue }
    // The trigger only judges the date order when a date actually changes — a no-op patch on a legacy bad row is not a problem.
    if (end && start && end < start && (end !== r.end_date || start !== r.start_date)) out.push({ name, reason: TERMINATION_COPY.beforeStart })
  }
  return out
}

export function summarizeProblems(problems: { name: string; reason: string }[]): string {
  const byReason = new Map<string, string[]>()
  for (const p of problems) byReason.set(p.reason, [...(byReason.get(p.reason) ?? []), p.name])
  return [...byReason].map(([reason, names]) =>
    `${reason} (${names.slice(0, 5).join(', ')}${names.length > 5 ? ` +${names.length - 5} more` : ''})`).join(' ')
}
