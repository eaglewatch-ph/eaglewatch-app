// app/notifications/unsubscribe/actions.ts
//
// POST-only unsubscribe handler reached from the confirm form on
// /notifications/unsubscribe. Server action so the click → DB flip is
// a single round-trip with no client JS.
//
// Why POST-only: email scanners (Gmail prefetch, Outlook Safe Links,
// corporate spam filters) GET every URL in an email to scan it. If this
// action ran on the GET render of the page, those scanners would
// silently unsubscribe every recipient. The page render is now read-only
// and the only path that flips prefs is the explicit form submission.
//
// Auth: NONE. The unsubscribe link is signed with HMAC (see
// lib/notifications/unsubscribe-tokens.ts); a valid signature is the
// only credential the user holds. We therefore use the service-role
// client so we can write to user_notification_preferences without an
// auth session.
//
// The optional-vs-mandatory filter mirrors the prefs save action: we
// only ever persist toggles for kinds in OPTIONAL_NOTIFICATIONS.
// Mandatory kinds aren't user-toggleable so we redirect back with an
// error code rather than silently succeed.

'use server'

import { redirect } from 'next/navigation'
import { verifyUnsubscribeToken, UNSUBSCRIBE_ALL } from '@/lib/notifications/unsubscribe-tokens'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { OPTIONAL_NOTIFICATIONS, type NotificationKind } from '@/lib/guard-requests/types'
import { writeNotificationPrefsMerged } from '@/lib/notifications/prefs-write'

// authz-ok: public-by-design — authorized by an HMAC-SHA256 token over `userId|kind|issuedAt` with a timing-safe compare (lib/notifications/unsubscribe-tokens.ts); the recipient's userId is inside the signed payload, so it cannot be forged or retargeted without UNSUBSCRIBE_SECRET.
export async function performUnsubscribe(formData: FormData): Promise<void> {
  const token = (formData.get('token') as string | null) ?? ''
  if (!token) redirect('/notifications/unsubscribe')

  const decoded = verifyUnsubscribeToken(token)
  if (!decoded) {
    // Invalid token: send the user back to the bare page so it can
    // render its own "invalid/expired link" message via the same
    // verify call. Avoids a separate err code for the same case.
    redirect('/notifications/unsubscribe')
  }

  if (!hasAdminClient()) {
    redirect(`/notifications/unsubscribe?t=${encodeURIComponent(token)}&err=config`)
  }

  // Figure out which kinds to flip off. 'all' = every optional kind;
  // otherwise just the one — but only if it's actually optional. A
  // signed token for a mandatory kind redirects back with err=mandatory
  // so the user sees a clear message rather than a silent success.
  let kindsToDisable: NotificationKind[]
  if (decoded.kind === UNSUBSCRIBE_ALL) {
    kindsToDisable = Array.from(OPTIONAL_NOTIFICATIONS)
  } else if (OPTIONAL_NOTIFICATIONS.has(decoded.kind as NotificationKind)) {
    kindsToDisable = [decoded.kind as NotificationKind]
  } else {
    redirect(`/notifications/unsubscribe?t=${encodeURIComponent(token)}&err=mandatory`)
  }

  // Merge onto the STORED prefs so the user's other opt-outs survive. The helper reads the row strictly (a failed read writes nothing, so it can
  // never replace the stored opt-outs with just this one) and writes only against the version it read, retrying on a concurrent save.
  const result = await writeNotificationPrefsMerged(createAdminClient(), decoded.userId, (stored) => {
    const merged: Record<string, boolean> = { ...(stored?.prefs && typeof stored.prefs === 'object' ? (stored.prefs as Record<string, boolean>) : {}) }
    for (const k of kindsToDisable) merged[k] = false
    return { prefs: merged }
  })
  if (!result.ok) {
    // Any failure (unreadable row, write error, repeated conflict) lands on the same "try again" page; nothing was lost.
    console.error('[unsubscribe] could not update the notification prefs')
    redirect(`/notifications/unsubscribe?t=${encodeURIComponent(token)}&err=write`)
  }

  redirect(`/notifications/unsubscribe?t=${encodeURIComponent(token)}&done=1`)
}
