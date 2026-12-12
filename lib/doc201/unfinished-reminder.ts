// lib/doc201/unfinished-reminder.ts
//
// Pure decision behind the hourly "201 import left unfinished" heads-up
// (app/api/cron/doc201-unfinished-import/route.ts). No clock, no I/O: the route
// reads every unfinished batch (import/unfinished.ts) and the cursor, hands both
// here, and acts on the result.
//
// Overdue = a stopped or superseded batch that has been unfinished for STRICTLY
// more than an hour (`unfinishedSince` = commit_started_at ?? created_at, so this
// is "unfinished since at least", never "stopped exactly N hours ago"). A batch
// that is 'saving' is a commit running right now and is never overdue.
//
// Dedupe: the cursor maps batch id -> PHT date it was last nudged, so a batch
// nudges at most once per PHT day. The next cursor keeps a stamp for EVERY batch
// that is still unfinished, whatever its state right now: a retry can flip a
// notified batch to 'saving' and back to 'stopped' within the day, and dropping
// its stamp on the way would nudge it a second time. Only ids absent from the
// (complete, successful) read are pruned.
import type { Doc201UnfinishedState } from '@/app/dashboard/admin/deployment/expiring-files/import/unfinished'

/** An import is overdue once it has been unfinished for MORE than this. */
export const UNFINISHED_OVERDUE_MINUTES = 60
const OVERDUE_MS = UNFINISHED_OVERDUE_MINUTES * 60_000

/** batch id -> PHT date (YYYY-MM-DD) of its last nudge. */
export type UnfinishedNudgeCursor = Record<string, string>

/** The slice of Doc201UnfinishedImport the decision needs. Deliberately has no filename. */
export interface UnfinishedBatchRef {
  importId: string
  state?: Doc201UnfinishedState
  unfinishedSince: string
}

export interface UnfinishedNudgeDecision {
  /** Every unfinished batch the read returned (any state). */
  unfinished: number
  /** stopped|superseded and unfinished for more than an hour. */
  overdue: UnfinishedBatchRef[]
  /** overdue and not yet nudged today (PHT). */
  due: UnfinishedBatchRef[]
  nextCursor: UnfinishedNudgeCursor
  /** nextCursor differs from the cursor that was read (stamped and/or pruned). */
  cursorChanged: boolean
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** Parse the stored cursor text. Anything malformed (bad JSON, non-object, bad stamps) reads as no stamps. */
export function parseUnfinishedNudgeCursor(raw: unknown): UnfinishedNudgeCursor {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const out: UnfinishedNudgeCursor = {}
  for (const [id, stamp] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof stamp === 'string' && DATE_RE.test(stamp)) out[id] = stamp
  }
  return out
}

export function formatUnfinishedNudgeCursor(cursor: UnfinishedNudgeCursor): string {
  return JSON.stringify(cursor)
}

function sameCursor(a: UnfinishedNudgeCursor, b: UnfinishedNudgeCursor): boolean {
  const ak = Object.keys(a)
  if (ak.length !== Object.keys(b).length) return false
  return ak.every((k) => b[k] === a[k])
}

export function decideDoc201UnfinishedNudges(input: {
  rows: readonly UnfinishedBatchRef[]
  cursor: UnfinishedNudgeCursor
  nowMs: number
  /** PHT date, YYYY-MM-DD (todayPHT). */
  today: string
}): UnfinishedNudgeDecision {
  const { rows, cursor, nowMs, today } = input
  const overdue = rows.filter((r) => {
    if (r.state !== 'stopped' && r.state !== 'superseded') return false
    const sinceMs = Date.parse(r.unfinishedSince)
    return Number.isFinite(sinceMs) && nowMs - sinceMs > OVERDUE_MS
  })
  const due = overdue.filter((r) => {
    const stamp = cursor[r.importId]
    return stamp === undefined || stamp < today
  })
  const nextCursor: UnfinishedNudgeCursor = {}
  for (const r of rows) {
    if (cursor[r.importId] !== undefined) nextCursor[r.importId] = cursor[r.importId]
  }
  for (const r of due) nextCursor[r.importId] = today
  return { unfinished: rows.length, overdue, due, nextCursor, cursorChanged: !sameCursor(cursor, nextCursor) }
}

/** "1 hour" / "5 hours" / "3 days" for how long ago the oldest batch began (floor; > 1 hour by construction). */
export function unfinishedForLabel(sinceMs: number, nowMs: number): string {
  const mins = Math.max(0, Math.floor((nowMs - sinceMs) / 60_000))
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`
  if (mins >= 48 * 60) return plural(Math.floor(mins / (24 * 60)), 'day')
  return plural(Math.max(1, Math.floor(mins / 60)), 'hour')
}

export interface UnfinishedNudgeText {
  title: string
  body: string
  stopped: number
  superseded: number
}

/**
 * The notification wording for the due batches. Counts, the oldest age and where
 * to go only: NEVER a filename or any other uploaded text (filenames are free
 * text and can carry a person's name).
 */
export function unfinishedNudgeText(due: readonly UnfinishedBatchRef[], nowMs: number): UnfinishedNudgeText {
  const stopped = due.filter((r) => r.state === 'stopped').length
  const superseded = due.filter((r) => r.state === 'superseded').length
  const total = stopped + superseded
  const oldestMs = Math.min(...due.map((r) => Date.parse(r.unfinishedSince)).filter(Number.isFinite))
  const forLabel = unfinishedForLabel(oldestMs, nowMs)
  const where = 'Open 201 Files Audit → Import'
  if (total === 1) {
    return superseded === 1
      ? {
          title: '201 import left unfinished', stopped, superseded,
          body: `A 201 list import has been unfinished for over ${forLabel}, and a newer import has since been saved, so it is out of date. ${where} and Discard it.`,
        }
      : {
          title: '201 import left unfinished', stopped, superseded,
          body: `A 201 list import has been unfinished for over ${forLabel}. ${where} and press Finish import.`,
        }
  }
  const parts: string[] = []
  if (stopped > 0) parts.push(`press Finish import on the ${stopped} that stopped`)
  if (superseded > 0) parts.push(`Discard the ${superseded} that ${superseded === 1 ? 'is' : 'are'} out of date because a newer import has since been saved`)
  return {
    title: `${total} 201 imports left unfinished`, stopped, superseded,
    body: `${total} 201 list imports have been unfinished, the oldest for over ${forLabel}. ${where}: ${parts.join(', and ')}.`,
  }
}
