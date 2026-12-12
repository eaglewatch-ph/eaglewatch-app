// lib/deployment-stats/digest-attachment.ts
//
// The first-Monday PDF attachment (PR 5b, Task 11, P17; plan docs/brainstorms/2026-11-11-stats-weekly-digest-monthly-pdf-pr5-plan.md).
//
// ONE immutable attachment DECISION per first-Monday week, failure included, stored in `deployment_stat_digest_attachments`: either the
// bytes of last month's report ('attached') or the reason there are none ('failed'). Whoever freezes a scope row (`ensureDigestWeek`: the
// cron, a department scope, "email me now") copies that status, so a frozen note and the attachment cannot disagree, a 12:00 retry never
// renders again, and a scope first frozen late gets the 08:00 outcome. Two overlapping builders may both render; only the first insert is
// stored and both re-read it. A read error freezes nothing (the caller skips the week this run); a missing table is `schema_missing`.
//
// The renderer is the shared `buildMonthlyPdf` with the service-role client: the same paper as the statistics page download.
// Logs carry constant messages only (h14); every Supabase `.error` is checked (h19).
import 'server-only'
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { addMonthsPHT } from '@/lib/datetime/pht'
import { buildMonthlyPdf } from './monthly-pdf-build'
import { decodeByteaHex } from './past-digests'
import { MISSING_TABLE_CODES, hasCode } from './schema-errors'
import { digestSendMonday, isFirstMondayOfMonth } from './weekly-digest'

// The Supabase boundary is untyped while the generated DB types lag the migration.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = SupabaseClient<any, any, any>

const ATTACHMENTS = 'deployment_stat_digest_attachments'

/** The table's own CHECK (`octet_length(pdf) BETWEEN 1 AND 3145728`): bytea travels as hex JSON through PostgREST, about double (Fable P3). */
export const MAX_ATTACHMENT_BYTES = 3_145_728

export type AttachmentDecision =
  | { status: 'attached'; month: string; filename: string; contentBase64: string; sha256: string }
  | { status: 'failed'; month: string; reason: 'render' | 'too_large' }

export type AttachmentDecisionResult = AttachmentDecision | null | { error: 'read' } | { skipped: 'schema_missing' }

type StoredRow = {
  month: string
  status: string
  failure_reason: string | null
  filename: string | null
  pdf: unknown
  sha256: string | null
}

/** The week's stored decision. null = no row. Never renders. */
async function readStored(sb: Sb, weekStart: string): Promise<{ decision: AttachmentDecision | null } | { error: 'read' } | { skipped: 'schema_missing' }> {
  const { data, error } = await sb.from(ATTACHMENTS).select('month, status, failure_reason, filename, pdf, sha256').eq('week_start', weekStart).maybeSingle()
  if (error) {
    if (hasCode(error, MISSING_TABLE_CODES)) return { skipped: 'schema_missing' }
    console.error('[stats-digest] attachment decision read failed')
    return { error: 'read' }
  }
  const row = data as StoredRow | null
  if (!row) return { decision: null }
  if (row.status === 'failed') {
    return { decision: { status: 'failed', month: row.month, reason: row.failure_reason === 'too_large' ? 'too_large' : 'render' } }
  }
  const bytes = decodeByteaHex(row.pdf)
  if (row.status !== 'attached' || !bytes || !row.filename || !row.sha256) {
    // The table's CHECK makes this impossible; fail closed rather than send a note that promises a file we cannot attach.
    console.error('[stats-digest] attachment decision unreadable')
    return { error: 'read' }
  }
  return { decision: { status: 'attached', month: row.month, filename: row.filename, contentBase64: bytes.toString('base64'), sha256: row.sha256 } }
}

const failed = (reason: 'render' | 'too_large'): Record<string, unknown> => ({ status: 'failed', failure_reason: reason, filename: null, pdf: null, sha256: null })

/** The report month a week's email carries: the calendar month before the month of the Monday it is emailed. */
function reportMonthOf(weekStart: string): string {
  return addMonthsPHT(`${digestSendMonday(weekStart).slice(0, 7)}-01`, -1).slice(0, 7)
}

/**
 * Read-only: the stored decision for a week (what the send step attaches, read ONCE per run). null when the week is not a first-Monday
 * week or nothing is stored yet.
 */
export async function readAttachmentDecision(sb: Sb, weekStart: string): Promise<AttachmentDecisionResult> {
  if (!isFirstMondayOfMonth(digestSendMonday(weekStart))) return null
  const r = await readStored(sb, weekStart)
  return 'decision' in r ? r.decision : r
}

/**
 * The week's attachment decision, made once. null when `digestSendMonday(weekStart)` is not a first Monday. Otherwise: read; absent ->
 * render the month before that Monday's month, store the OUTCOME (insert, ignoreDuplicates), re-read: the stored row is the decision,
 * whoever won the insert.
 */
export async function ensureAttachmentDecision(sb: Sb, weekStart: string, nowIso: string): Promise<AttachmentDecisionResult> {
  const sendMonday = digestSendMonday(weekStart)
  if (!isFirstMondayOfMonth(sendMonday)) return null

  const existing = await readStored(sb, weekStart)
  if ('error' in existing || 'skipped' in existing) return existing
  if (existing.decision) return existing.decision

  const month = reportMonthOf(weekStart)
  let outcome: Record<string, unknown>
  try {
    const built = await buildMonthlyPdf({ sb, month, dept: null, today: sendMonday, nowIso })
    if ('error' in built) {
      console.error('[stats-digest] monthly pdf refused')
      outcome = failed('render')
    } else if (built.buffer.length > MAX_ATTACHMENT_BYTES || built.buffer.length === 0) {
      console.error('[stats-digest] monthly pdf too large to attach')
      outcome = built.buffer.length === 0 ? failed('render') : failed('too_large')
    } else {
      outcome = {
        status: 'attached',
        failure_reason: null,
        filename: built.filename,
        pdf: `\\x${built.buffer.toString('hex')}`, // PostgREST writes a bytea from its hex form
        sha256: createHash('sha256').update(built.buffer).digest('hex'),
      }
    }
  } catch {
    console.error('[stats-digest] monthly pdf render failed')
    outcome = failed('render')
  }

  const ins = await sb.from(ATTACHMENTS).upsert({ week_start: weekStart, month, ...outcome }, { onConflict: 'week_start', ignoreDuplicates: true })
  if (ins.error) {
    if (hasCode(ins.error, MISSING_TABLE_CODES)) return { skipped: 'schema_missing' }
    console.error('[stats-digest] attachment decision insert failed')
    return { error: 'read' }
  }
  const stored = await readStored(sb, weekStart)
  if ('error' in stored || 'skipped' in stored) return stored
  return stored.decision ?? { error: 'read' }
}
