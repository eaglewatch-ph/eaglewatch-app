'use client'

import { fileThirdDayUpdate } from '../rbtd/decision-support-actions'
import { localSessionUser } from '@/lib/offline/local-session'
import type { PendingThirdDayUpdate } from './ScreeningCriteria'

// Day-one 3rd-day updates: on a brand-new SL/EL filing the user can stage
// 3rd-day updates *before* the leave row exists (there is no parent movement to
// attach them to yet). They collect in a local "pending" list; once the leave
// is saved and `submitMovement` returns the new id, we file each one against it.
//
// Attachments are uploaded eagerly in the modal (EagerUploader), so each
// pending update already carries a finished reference — no upload needed here.
// Returns a {filed, failed, skipped} tally so the host form can surface a toast.
//
// The sends run after the leave is saved, in sequence, so another account can sign in on this device part-way through
// (quick-file submitLocked, or a changed auth cookie: see accountChangedSince). `isLocked` is read LIVE before every send, including the first: once it is true the rest are
// not sent (they would go out on the new account's cookie) and are counted as `skipped`.
// Who is filing: the account id to compare the cookie against later. Taken at submit start, BEFORE the leave is saved: the
// quick-file panel's latched id (`userId` prop) when set, else whoever the auth cookie says is signed in right now. Null when
// neither is known (nothing to compare with, so accountChangedSince can never report a change).
export function pinFilerAccount(userId: string | null | undefined): string | null {
  if (userId) return userId
  const s = localSessionUser()
  return s.kind === 'user' ? s.id : null
}

// True when the auth cookie NOW names a different signed-in account than the one that started the filing. The server action
// runs as whoever the cookie says, and the cookie is readable synchronously with no auth lock, so this needs no mounted form:
// MovementPanel closes (unmounts) the form BEFORE onSubmit's result returns, so a ref fed by the form's own effect goes stale.
// A signed-out or unreadable cookie is NOT "another account" (signed-out is not locked): those sends go ahead and fail
// server-side, which the "failed to log" toast already covers.
export function accountChangedSince(filerId: string | null): boolean {
  if (!filerId) return false
  const s = localSessionUser()
  return s.kind === 'user' && s.id !== filerId
}

export async function filePendingThirdDayUpdates(opts: {
  pending: PendingThirdDayUpdate[]
  guardId: string
  parentMovementId: string
  leaveType: 'sick' | 'emergency'
  isLocked?: () => boolean
}): Promise<{ filed: number; failed: number; skipped: number }> {
  let filed = 0
  let failed = 0
  let skipped = 0

  for (let i = 0; i < opts.pending.length; i++) {
    if (opts.isLocked?.()) { skipped = opts.pending.length - i; break }
    const p = opts.pending[i]
    const res = await fileThirdDayUpdate({
      guardId: opts.guardId,
      parentMovementId: opts.parentMovementId,
      reportDate: p.reportDate,
      conditionUpdate: p.conditionUpdate,
      contactedBy: p.contactedBy,
      leaveType: opts.leaveType,
      // attachment already uploaded eagerly in the modal — just persist its stored reference (movement-documents/<key>).
      attachmentUrl: p.attachmentUrl ?? null,
      // Filed *with* the leave at creation time — these are not retroactive, so
      // they must not carry the "filed retroactively" badge.
      filedDuringRbtdReview: false,
    })
    if (res.ok) filed += 1
    else failed += 1
  }

  return { filed, failed, skipped }
}

const updates = (n: number) => `${n} 3rd-day update${n === 1 ? '' : 's'}`

// The toast for a finished day-one filing, or null when nothing was staged. Without a lock stop it keeps the original wording;
// with one (skipped > 0) it states every outcome once, so "some logged, then locked" never reads as a contradiction.
export function thirdDayResultToast(
  r: { filed: number; failed: number; skipped: number },
  total: number,
): { kind: 'error' | 'success'; message: string } | null {
  if (r.skipped > 0) {
    const parts: string[] = []
    if (r.filed > 0) parts.push(`${updates(r.filed)} ${r.filed === 1 ? 'was' : 'were'} logged`)
    if (r.failed > 0) parts.push(`${updates(r.failed)} failed to log`)
    parts.push(`${updates(r.skipped)} ${r.skipped === 1 ? 'was' : 'were'} NOT logged because another account signed in on this device`)
    const missing = r.failed + r.skipped
    return {
      kind: 'error',
      message: `Leave saved. ${parts.join('; ')}. Sign back in and re-add ${missing === 1 ? 'it' : 'them'} from the leave record.`,
    }
  }
  if (r.failed > 0) {
    return { kind: 'error', message: `Leave saved, but ${r.failed} of ${total} 3rd-day update(s) failed to log. Re-add them from the leave record.` }
  }
  if (r.filed > 0) return { kind: 'success', message: `${r.filed} 3rd-day update${r.filed === 1 ? '' : 's'} logged.` }
  return null
}
