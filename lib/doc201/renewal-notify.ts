// lib/doc201/renewal-notify.ts
//
// Personal notification to the SUBJECT GUARD about their own renewal
// submission (approve / reject / withdrawn-by-someone-else). Writes to the
// personal `notifications` table (recipient_id + kind + payload — title/body
// derived by render-personal, same as movements/guard-requests), which is
// what the guard home Inbox card and /dashboard/notifications read.
// Server-only: takes the admin client as a parameter (renewal-server.ts rule).
import 'server-only'

import { isKindDisabled } from '@/lib/notifications/dispatch'

export async function notifyGuardRenewalDecided(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  args: {
    employeeId: string
    docLabel: string
    outcome: 'approved' | 'rejected' | 'withdrawn'
    reason?: string | null
    newExpiry?: string | null
    /** What the guard THEMSELF typed, passed only when the admin corrected it
     *  on approval — so the notification can name the difference and the same
     *  mistake stops recurring. Absent on an uncorrected approval. */
    submittedExpiry?: string | null
  },
): Promise<void> {
  if (await isKindDisabled('personal', 'doc201_renewal.self_decided')) return
  const { data: emp } = await admin
    .from('employees').select('user_id, linked_user_ids').eq('id', args.employeeId).maybeSingle()
  const ids = [...new Set([emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])])]
    .filter((x): x is string => typeof x === 'string')
  if (ids.length === 0) return
  const { error } = await admin.from('notifications').insert(
    ids.map((uid) => ({
      recipient_id: uid,
      kind: 'doc201_renewal.self_decided',
      payload: {
        doc_label: args.docLabel,
        outcome: args.outcome,
        ...(args.reason ? { reason: args.reason } : {}),
        ...(args.newExpiry ? { new_expiry: args.newExpiry } : {}),
        ...(args.submittedExpiry ? { submitted_expiry: args.submittedExpiry } : {}),
      },
    })),
  )
  if (error) console.error('[doc201] notifyGuardRenewalDecided insert failed:', error)
}

/** Personal "your rejection was undone" notice, fired when a rejected
 *  submission is reopened AND it was self-filed by the subject guard. Kept
 *  as its own kind (`doc201_renewal.reopened`) rather than a third outcome
 *  on `self_decided` — a reopen is not a decision, and the copy needs to say
 *  plainly that no new photo is needed, which the decided rendering doesn't
 *  carry. */
export async function notifyGuardRenewalReopened(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  args: { employeeId: string; docLabel: string },
): Promise<void> {
  if (await isKindDisabled('personal', 'doc201_renewal.reopened')) return
  const { data: emp } = await admin
    .from('employees').select('user_id, linked_user_ids').eq('id', args.employeeId).maybeSingle()
  const ids = [...new Set([emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])])]
    .filter((x): x is string => typeof x === 'string')
  if (ids.length === 0) return
  const { error } = await admin.from('notifications').insert(
    ids.map((uid) => ({
      recipient_id: uid,
      kind: 'doc201_renewal.reopened',
      payload: { doc_label: args.docLabel },
    })),
  )
  if (error) console.error('[doc201] notifyGuardRenewalReopened insert failed:', error)
}
