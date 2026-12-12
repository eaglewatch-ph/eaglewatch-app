// In-app notices for the Beyond 12 / Unmanned Post report (registry keys beyond_12_filed / _finalized / _updated: Post Deployment and
// Manhour admins and managers). Server-only, NOT a 'use server' module: it has no authorization of its own and must never become an
// endpoint. A failed notice is logged (constant message + ids) and never fails the save it follows.
import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { notifyAdmins, type AdminNotifyResult } from '@/lib/notifications/admin-notify'
import type { Beyond12ReportType, Beyond12Stage } from './types'

export type Beyond12NoticeType = 'beyond_12_filed' | 'beyond_12_finalized' | 'beyond_12_updated' | 'beyond_12_reopened' | 'beyond_12_initial_overdue'

const WORDS: Record<Beyond12NoticeType, { title: string; body: string }> = {
  beyond_12_filed: {
    title: 'filed (initial)',
    body: 'A supervisor filed this report as INITIAL. Some details may still be to follow. Open it to see what is known so far.',
  },
  beyond_12_finalized: {
    title: 'completed (final)',
    body: 'A supervisor completed this report as FINAL. Post Deployment and Manhour each need to acknowledge it.',
  },
  beyond_12_updated: {
    title: 'changed after acknowledgement',
    body: 'A supervisor changed this report after it was acknowledged, so the acknowledgements were cleared. Check the new details and acknowledge again.',
  },
  // The reopen REASON is deliberately not in the notice (free text from an admin: it is shown on the report only).
  beyond_12_reopened: {
    title: 'reopened',
    body: 'An admin reopened this report. Check the reason on the report and acknowledge again.',
  },
  beyond_12_initial_overdue: {
    title: 'still Initial after 24 hours',
    body: 'A supervisor filed this report as INITIAL more than 24 hours ago and it is not completed as Final yet. Follow up with the supervisor.',
  },
}

export type Beyond12NoticeInput = {
  type: Beyond12NoticeType
  reportId: string
  detachmentId: string | null
  reportType: Beyond12ReportType | null
  stage: Beyond12Stage
  /** The client submission / op id of the save this notice follows (the key also carries the report id: an op id is only unique per report). The
   *  first send and its replay carry the same one, so a queued copy and a replay share one provider key; a new save (a re-finalize after a reopen) carries a new one and is not dropped as a duplicate. */
  opId?: string
  /** A replayed save: send only when no notice of this type exists for the report (the first one may have been lost). */
  onlyIfNone?: boolean
}

async function noticeExists(reportId: string, type: Beyond12NoticeType): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any)
    .from('admin_notifications').select('id').eq('resource_id', reportId).eq('type', type).limit(1)
  // A failed read cannot prove the notice went out; a duplicate notice is cheaper than a lost one.
  if (error) return null
  const first = Array.isArray(data) ? (data[0] as { id?: string } | undefined) : undefined
  return first?.id ?? null
}

async function detachmentName(detachmentId: string | null): Promise<string | null> {
  if (!detachmentId) return null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (createAdminClient() as any).from('detachments').select('name').eq('id', detachmentId).maybeSingle()
  return (data as { name?: string } | null)?.name ?? null
}

/** Never throws. Returns what notifyAdmins did (callers that ignore it are unchanged); null = the notice threw (logged). With onlyIfNone, an
 *  existing notice answers as an in-app row already written. */
export async function notifyBeyond12(input: Beyond12NoticeInput): Promise<AdminNotifyResult | null> {
  try {
    if (input.onlyIfNone) {
      const existing = await noticeExists(input.reportId, input.type)
      if (existing) return { inAppExpected: true, inAppRowId: existing, emailSent: false }
    }
    const name = await detachmentName(input.detachmentId)
    const what = input.reportType === 'unmanned_post' ? 'Unmanned post report' : 'Beyond 12 hours report'
    const words = WORDS[input.type]
    return await notifyAdmins(
      {
        allFailed: 'queue',
        type: input.type,
        // A save and its replay (same opId) must share one provider key with a queued copy. A notice with no opId but onlyIfNone (the hourly
        // reminder's department leg) is replayed on a missing inbox row, so it keys on the report. Other notices may legitimately repeat for
        // one report, so they keep a fresh key.
        ...(input.opId ? { idempotencyBase: `${input.type}:${input.reportId}:${input.opId}` } : input.onlyIfNone ? { idempotencyBase: `${input.type}:${input.reportId}` } : {}),
        priority: 'medium',
        detachmentId: input.detachmentId ?? undefined,
        resourceType: 'beyond_12_hours',
        resourceId: input.reportId,
        title: `${what} ${words.title}${name ? ` · ${name}` : ''}`,
        body: words.body,
        payload: {
          report_id: input.reportId,
          detachment_id: input.detachmentId,
          report_type: input.reportType,
          stage: input.stage,
        },
      },
      input.detachmentId ? { detachmentId: input.detachmentId } : {},
    )
  } catch (error) {
    console.error('[beyond12] notice failed', { reportId: input.reportId, kind: input.type, error })
    return null
  }
}
