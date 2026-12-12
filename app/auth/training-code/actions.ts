// app/auth/training-code/actions.ts
'use server'
import { redirect } from 'next/navigation'
import type { EmailOtpType } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { consumeTrainingInvite } from '@/lib/training/invite-consume'
import { hashInviteToken, buildTrainingCodeEmailHtml, inviteAppUrl } from '@/lib/training/invite'
import { classifyInvite, mintInviteLink, INVITE_ACCOUNT_EXISTS_TEXT } from '@/lib/training/invite-landing'
import { sendEmail } from '@/lib/notifications/email'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'

export type CodeState = { error?: string }

// authz-ok: public-by-design — pre-session OTP exchange in the login flow;
// the invite token is hashed and looked up in the database, abuse is bounded by
// gate('training_invite_consume'), and the eventual account link is
// enforced by link_profile_via_training_invite (auth.uid() check, invite
// verified and employee derived in SQL).
export async function submitTrainingCode(_prev: CodeState, formData: FormData): Promise<CodeState> {
  const email = String(formData.get('email') ?? '').trim().toLowerCase()
  const token = String(formData.get('code') ?? '').trim()
  const invite = String(formData.get('invite') ?? '').trim()
  if (!email || !/^\d{6}$/.test(token)) return { error: 'Enter your email and the 6-digit code.' }

  const rl = await gate('training_invite_consume', `email:${email}`)
  if (!rl.allowed) return { error: rateLimitError(rl, 'training_invite_consume').message }

  const supabase = await createClient()
  const { error } = await supabase.auth.verifyOtp({ email, token, type: 'email' as EmailOtpType })
  if (error) return { error: 'That code is invalid or has expired. Ask HR to resend.' }

  // R5-B1: a self sign-up login is signed in but not linked: say why instead of walking it into the training portal
  if (invite && (await consumeTrainingInvite(invite).catch(() => null)) === 'account_exists') return { error: INVITE_ACCOUNT_EXISTS_TEXT }
  redirect('/dashboard/training')
}

export type RequestCodeState = { error?: string; sent?: boolean }

/**
 * Fallback for guards whose invite button/link fails: given a valid invite
 * token, mint a fresh Supabase email OTP and mail JUST the 6-digit code to
 * the invite's own sent_to address (never a caller-supplied one). Creates the
 * auth user on demand, same as the mint-on-click landing route.
 *
 * authz-ok: token-scoped — authorized by the unguessable invite token in the
 * args (hashed, then matched against `training_invites.token_hash`, and
 * rejected unless `classifyInvite` says valid). The code is only ever mailed
 * to that invite's own `sent_to` address, never to a caller-supplied one, so
 * holding the token is the whole authorization. Pre-session by design: the
 * guard has no account yet — creating it is what this action does.
 */
export async function requestTrainingCode(
  _prev: RequestCodeState,
  formData: FormData,
): Promise<RequestCodeState> {
  const raw = String(formData.get('invite') ?? '').trim()
  if (!raw) return { error: 'This page needs a valid invite link. Use the link from your email.' }

  const admin = createAdminClient()
  const tokenHash = hashInviteToken(raw)
  const { data: invite } = await admin
    .from('training_invites')
    .select('id, employee_id, sent_to, consumed_at, expires_at')
    .eq('token_hash', tokenHash)
    .maybeSingle()

  const state = classifyInvite(invite, Date.now())
  if (state === 'consumed') return { error: 'This invite was already used — your account is active. Sign in instead.' }
  if (state === 'expired') return { error: 'This invite has expired. Ask HR to send a new one.' }
  if (state !== 'valid') return { error: 'This invite link isn’t valid. Use the link from your email, or ask HR to resend.' }

  const rl = await gate('training_code_request', `invite:${tokenHash}`)
  if (!rl.allowed) return { error: rateLimitError(rl, 'training_code_request').message }

  // Funnel stamp: a code request is engagement too (first one wins).
  // A failed stamp stops here, before createUser; the invite is then re-read by id (a stamp on a deleted invite matches no row, no error, #2932 R3-B1).
  // That read cannot see a revoke committing after it: the account creation itself is guarded in-transaction (guard_training_invite_user_insert, #2983).
  const { error: stampErr } = await (admin as any)
    .from('training_invites')
    .update({ clicked_at: new Date().toISOString() })
    .eq('id', invite!.id)
    .is('clicked_at', null)
  if (stampErr) return { error: 'Could not prepare your account. Ask HR for help.' }

  const { data: again } = await admin
    .from('training_invites')
    .select('consumed_at, expires_at')
    .eq('id', invite!.id)
    .maybeSingle()
  if (classifyInvite(again, Date.now()) !== 'valid') return { error: 'Could not prepare your account. Ask HR for help.' }

  const email = (invite!.sent_to as string).trim().toLowerCase()
  const minted = await mintInviteLink(admin, email, invite!.id)
  if (!minted.ok && minted.reason === 'account_exists') return { error: INVITE_ACCOUNT_EXISTS_TEXT }
  if (!minted.ok) return { error: 'Could not generate a code right now. Try again in a minute.' }
  const otpCode = minted.properties.email_otp
  if (!otpCode) return { error: 'Could not generate a code right now. Try again in a minute.' }

  // Authoritative check, after the code exists and before it is mailed: an invite revoked/deleted any time up to here yields no code (createUser already refused a revoke before this point, #2983).
  // A revocation after this read is equivalent to a request that completed just before it (#2932 R4-B1).
  const { data: last } = await admin
    .from('training_invites')
    .select('consumed_at, expires_at')
    .eq('id', invite!.id)
    .maybeSingle()
  if (classifyInvite(last, Date.now()) !== 'valid') return { error: 'Could not prepare your account. Ask HR for help.' }

  const { data: emp } = await admin
    .from('employees')
    .select('full_name')
    .eq('id', invite!.employee_id)
    .maybeSingle()

  const appUrl = inviteAppUrl()
  const send = await sendEmail({
    to: email,
    subject: 'Your Eaglewatch sign-in code',
    html: buildTrainingCodeEmailHtml({
      guardName: emp?.full_name ?? 'Guard',
      otpCode,
      codeEntryUrl: `${appUrl}/auth/training-code?invite=${encodeURIComponent(raw)}`,
    }),
    log: { source: 'training', kind: 'training.invite_code', resourceType: 'employees', resourceId: invite!.employee_id },
  })
  if (!send.ok && process.env.NODE_ENV === 'production') {
    return { error: 'Could not send the code email. Try again in a minute.' }
  }
  return { sent: true }
}
