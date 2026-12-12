// lib/dar/claim-clash-record.ts
//
// What the app does when a DAR write is refused because another site already counts the guard for the day
// (20270116210000, dar_payroll_claims): put the refusal on the office's list (`dar_claim_clashes`) and say so in the message.
// Shared by the three supported writers: performDarSubmit (via=submit), saveDarEntry (card), amendDAR (admin_amend).
//
// Scope (plan G3): supported app submissions only. Not recorded: direct SQL / Data API writers (the database still refuses
// them), a failed holder lookup, a holder that released between the refusal and the lookup (the retry then saves).
import 'server-only'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import {
  existingClaimMessage, loadClaimHolders, loadGuardNames,
  type ExistingGuardClaim,
} from '@/lib/dar/duplicate-guard'

export type ClaimVia = 'submit' | 'card' | 'admin_amend'

/** One guard the write tried to claim, with the line the write carried (stored as passed; never re-derived). */
export type ClaimAttempt = {
  guardId: string
  detachmentId: string
  postId: string | null
  shift: string | null
  statusCode: string | null
  timeIn: string | null
  timeOut: string | null
}

// Both bells share a type and resource id and both carry an empty payload, so the title is what tells this bell from the "Guard on two reports" one.
const MOVE_REFUSED_TITLE = 'Guard move waiting for the office'

/**
 * EWT04 (a move refused: a closed payroll period nobody has allowed yet): ring the admins ONCE per pending decision. Generic on purpose, like the
 * clash bell (admin_notifications is readable by every admin; the sites, guard and date stay behind the gated list). A supervisor retrying
 * would ring it on every refusal, so nothing is sent while an UNREAD move-refused bell for that decision exists (the clash's own "Guard on two reports" bell does not count). Best-effort: never throws.
 */
export async function notifyMoveRefusedClosedPeriod(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any | null,
  error: { code?: string | null; details?: string | null } | null | undefined,
): Promise<void> {
  if (!adminClient || error?.code !== 'EWT04') return
  try {
    let clashId: unknown
    try { clashId = JSON.parse(error.details ?? '{}')?.clash_id } catch { clashId = undefined }
    if (typeof clashId !== 'string' || !clashId) return
    const { data: unread, error: readErr } = await adminClient
      .from('admin_notifications').select('id')
      .eq('type', 'dar.claim_clash').eq('resource_id', clashId).eq('title', MOVE_REFUSED_TITLE).eq('status', 'unread').limit(1)
    // A failed read sends anyway: a repeated bell is better than a lost one.
    if (!readErr && Array.isArray(unread) && unread.length > 0) return
    await notifyAdmins({
      allFailed: 'queue',
      type: 'dar.claim_clash',
      priority: 'high',
      resourceType: 'dar_claim_clashes',
      resourceId: clashId,
      title: MOVE_REFUSED_TITLE,
      body: "A site's report could not move a guard's hours because a payroll period is closed. Open the DAR dashboard.",
      payload: {},
    })
  } catch (e) {
    console.error('[dar/claim-clash] move-refused notify failed', { error: e })
  }
}

/** The database refused and the holder read failed (or the holder is already gone): nothing is recorded. */
export const CLAIM_LOOKUP_FAILED_MESSAGE =
  "Another site's report already counts one of these guards for this day. Try again in a minute, or call the office."

const OFFICE_TOLD = ' The office has been told.'

/**
 * Record one clash per attempt whose guard is held by ANOTHER site (the recorder returns nothing for a free guard-day or a
 * holder at the attempt site). Errors are logged and never block the message. Each NEW clash also pings the admins
 * (best-effort: the durable record is the clash row on the dashboard list). Returns how many clashes now stand recorded.
 */
export async function recordClaimClashes(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any,
  args: {
    workDate: string
    attempts: ClaimAttempt[]
    attemptedBy: string | null
    via: ClaimVia
    guardName?: (guardId: string) => string
    holderName?: (guardId: string) => string | null
  },
): Promise<{ recorded: number }> {
  let recorded = 0
  for (const a of args.attempts) {
    try {
      const { data, error } = await adminClient.rpc('dar_record_claim_clash', {
        p_guard: a.guardId,
        p_work_date: args.workDate,
        p_attempt_detachment: a.detachmentId,
        p_attempt_post: a.postId,
        p_attempt_shift: a.shift,
        p_attempt_status: a.statusCode,
        p_attempt_time_in: a.timeIn,
        p_attempt_time_out: a.timeOut,
        p_attempted_by: args.attemptedBy,
        p_attempted_via: args.via,
      })
      if (error) {
        console.error('[dar/claim-clash] record failed', { code: error.code, error })
        continue
      }
      const row = (Array.isArray(data) ? data[0] : data) as { clash_id?: string; is_new?: boolean } | null | undefined
      if (!row?.clash_id) continue
      recorded += 1
      if (row.is_new) {
        try {
          await notifyAdmins({
            allFailed: 'queue',
            type: 'dar.claim_clash',
            priority: 'high',
            resourceType: 'dar_claim_clashes',
            resourceId: row.clash_id,
            // Generic on purpose: admin_notifications rows are readable by EVERY admin, including those the list RPC refuses (no Manhour view),
            // so the guard, the sites and the date stay behind the gated dashboard list.
            title: 'Guard on two reports',
            body: "A guard is on two sites' reports. Open the DAR dashboard to sort it out.",
            payload: {},
          })
        } catch (e) {
          console.error('[dar/claim-clash] admin notify failed', { error: e })
        }
      }
    } catch (e) {
      console.error('[dar/claim-clash] record threw', { error: e })
    }
  }
  return { recorded }
}

/**
 * The message for a refusal whose holders are already known (the pre-check, or the lookup below). Cross-site holders are recorded
 * for the office; a claim at the attempt site itself keeps today's wording and is not recorded.
 */
export async function claimRefusalMessage(args: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any | null
  workDate: string
  claims: ExistingGuardClaim[]
  attempts: ClaimAttempt[]
  attemptedBy: string | null
  via: ClaimVia
  nameOf: (guardId: string) => string
}): Promise<string> {
  const foreignByGuard = new Map<string, string | null>()
  for (const c of args.claims) {
    const mine = args.attempts.find(a => a.guardId === c.guardId)
    if (mine && mine.detachmentId !== c.detachmentId) foreignByGuard.set(c.guardId, c.detachmentName)
  }
  let recorded = 0
  if (args.adminClient && foreignByGuard.size > 0) {
    ;({ recorded } = await recordClaimClashes(args.adminClient, {
      workDate: args.workDate,
      attempts: args.attempts.filter(a => foreignByGuard.has(a.guardId)),
      attemptedBy: args.attemptedBy,
      via: args.via,
      guardName: args.nameOf,
      holderName: g => foreignByGuard.get(g) ?? null,
    }))
  }
  return existingClaimMessage(args.claims, args.nameOf) + (recorded > 0 ? OFFICE_TOLD : '')
}

/**
 * The database refused with the claims constraint: find who holds each guard, then as above. FAIL-CLOSED: no service-role client,
 * a failed read, or nobody holding any more all give the lookup-failed copy and record nothing.
 */
export async function claimRefusalMessageFromDb(args: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any | null
  workDate: string
  attempts: ClaimAttempt[]
  attemptedBy: string | null
  via: ClaimVia
  /** Rows this write itself carries: a holder that is one of them is not "another site's" claim. */
  ignore: (key: { detachmentId: string; postId: string; shift: string }) => boolean
}): Promise<string> {
  if (!args.adminClient) return CLAIM_LOOKUP_FAILED_MESSAGE
  const holders = await loadClaimHolders(args.adminClient, {
    workDate: args.workDate,
    guardIds: args.attempts.map(a => a.guardId),
    ignore: args.ignore,
  })
  if (!holders.ok || holders.claims.length === 0) return CLAIM_LOOKUP_FAILED_MESSAGE
  const nameOf = await loadGuardNames(args.adminClient, holders.claims.map(c => c.guardId))
  return claimRefusalMessage({
    adminClient: args.adminClient, workDate: args.workDate, claims: holders.claims,
    attempts: args.attempts, attemptedBy: args.attemptedBy, via: args.via, nameOf,
  })
}
