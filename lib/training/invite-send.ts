// lib/training/invite-send.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { sendEmail } from '@/lib/notifications/email'
import { generateInviteToken, hashInviteToken, buildTrainingInviteEmailHtml, inviteAppUrl } from '@/lib/training/invite'
import { isPlaceholderEmail } from '@/lib/training/bulk-invite'

// Our own token's lifetime — NOT tied to Supabase's email OTP expiry (capped
// at 24h). The emailed link is mint-on-click: /auth/training-invite generates
// a fresh magic link when the guard actually clicks, so the Supabase token is
// always seconds old and this TTL can be as long as the drive needs.
export const INVITE_TTL_DAYS = 7
const INVITE_TTL_MS = INVITE_TTL_DAYS * 24 * 60 * 60 * 1000

export interface SendInviteResult {
  ok: boolean
  error?: string
  /** The provider gave no definite answer: the e-mail may have gone out, and its link is left working. */
  indeterminate?: boolean
  debug?: { rawToken: string; inviteUrl: string }
}

/**
 * Inserts a training_invites row and emails the guard a mint-on-click link.
 *
 * Deliberately does NOT create the Supabase auth user here — that happens in
 * /auth/training-invite when the guard clicks, so guards who never engage
 * leave no orphan auth users behind (and undeliverable addresses cost only an
 * unconsumed invite row).
 *
 * In non-production (or when EMAIL_NOTIFICATIONS_ENABLED is unset) sendEmail
 * no-ops; this function still returns ok:true (the invite row + link exist) —
 * callers/tests assert the row, not delivery.
 */
export async function sendTrainingInviteEmail(opts: {
  employeeId: string
  email: string
  guardName: string
  invitedBy: string
}): Promise<SendInviteResult> {
  const admin = createAdminClient()
  const email = opts.email.trim().toLowerCase()
  if (!email || !email.includes('@')) return { ok: false, error: 'A valid email address is required.' }
  if (isPlaceholderEmail(email)) {
    return { ok: false, error: 'Placeholder @eaglewatch.com.ph address — collect the guard’s real email first.' }
  }

  const rawToken = generateInviteToken()
  const tokenHash = hashInviteToken(rawToken)
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString()
  const { error: insErr } = await admin.from('training_invites').insert({
    employee_id: opts.employeeId, channel: 'email', token_hash: tokenHash,
    sent_to: email, expires_at: expiresAt, invited_by: opts.invitedBy,
  })
  if (insErr) {
    console.error('[training-invite] invite insert failed', { employeeId: opts.employeeId, error: insErr })
    return { ok: false, error: userFacingDbError(insErr, 'Could not record the invite. Please try again.') }
  }

  const base = inviteAppUrl()
  const inviteUrl = `${base}/auth/training-invite?invite=${encodeURIComponent(rawToken)}`
  const codeEntryUrl = `${base}/auth/training-code?invite=${encodeURIComponent(rawToken)}`

  const send = await sendEmail({
    to: email,
    subject: 'Your Eaglewatch guard portal is ready — tap to activate',
    html: buildTrainingInviteEmailHtml({
      guardName: opts.guardName, inviteUrl, codeEntryUrl, expiresDays: INVITE_TTL_DAYS,
    }),
    log: { source: 'training', kind: 'training.invite', resourceType: 'employees', resourceId: opts.employeeId },
  })

  const debug = process.env.NODE_ENV !== 'production' ? { rawToken, inviteUrl } : undefined
  if (!send.ok && process.env.NODE_ENV === 'production') {
    // A link nobody received must not read as a live invite for a week. Only this call's row, and only when the e-mail
    // surely did not go (held, or the provider said no): after a lost reply or a gateway's 502/503/504 it may have, and
    // its link must keep working.
    const didNotGo = send.suppressed || /^(Resend (?!50[234])\d{3}:|Email provider not configured)/.test(send.error)
    if (didNotGo) {
      const { error: expErr } = await (admin as any).from('training_invites')
        .update({ expires_at: new Date().toISOString() }).eq('token_hash', tokenHash)
      if (expErr) console.error('[training-invite] the unsent invite was not expired', { employeeId: opts.employeeId, error: expErr })
    }
    return { ok: false, error: send.error, ...(!didNotGo && { indeterminate: true }), debug }
  }
  return { ok: true, debug }
}
