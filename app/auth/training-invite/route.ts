// app/auth/training-invite/route.ts
//
// Mint-on-click landing for training invites. The emailed link carries only
// OUR invite token (7-day TTL, lib/training/invite-send.ts); this route
// validates it, creates the auth user on first engagement (so guards who
// never click leave no orphan auth users), generates a FRESH Supabase magic
// link — always seconds old, sidestepping the 24h email-OTP cap — and
// forwards to /auth/callback, which verifies the OTP, consumes the invite,
// and links the employee profile.
//
// Public route: middleware treats /auth/* as sessionless. Brute force is not
// a realistic threat (256-bit tokens, hashed lookup); the per-token gate
// bounds repeated minting on a leaked link.
import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hashInviteToken } from '@/lib/training/invite'
import { classifyInvite, mintInviteLink } from '@/lib/training/invite-landing'
import { gate } from '@/lib/rate-limit/wrap'

export const dynamic = 'force-dynamic'

// authz-ok: token-scoped — authorized by the unguessable training-invite token: looked up only by its hash (hashInviteToken), classified valid/
//   expired/consumed (classifyInvite), and rate-limited per token (gate) before any auth user or magic link is minted.
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url)
  const raw = searchParams.get('invite') ?? ''
  const codePage = (state: string) =>
    NextResponse.redirect(
      `${origin}/auth/training-code?invite=${encodeURIComponent(raw)}&state=${state}`,
    )
  if (!raw) return codePage('invalid')

  const admin = createAdminClient()
  const tokenHash = hashInviteToken(raw)
  const { data: invite } = await admin
    .from('training_invites')
    .select('id, employee_id, sent_to, consumed_at, expires_at')
    .eq('token_hash', tokenHash)
    .maybeSingle()

  const state = classifyInvite(invite, Date.now())
  if (state !== 'valid') return codePage(state)

  const rl = await gate('training_invite_landing', `invite:${tokenHash}`)
  if (!rl.allowed) return codePage('rate_limited')

  // Funnel stamp: first engagement (kept even if the mint below fails —
  // the guard DID click). coalesce preserves the first click's timestamp.
  // A failed stamp stops before createUser so a retry can still stamp it. A stamp on an invite deleted since the lookup matches zero rows
  // with no error, so the invite is re-read by id right before createUser (#2932 R3-B1). That read cannot see a revoke committing after it:
  // the account creation itself is guarded in-transaction (guard_training_invite_user_insert, #2983), so a late revoke fails createUser.
  const { error: stampErr } = await (admin as any)
    .from('training_invites')
    .update({ clicked_at: new Date().toISOString() })
    .eq('id', invite!.id)
    .is('clicked_at', null)
  if (stampErr) return codePage('error')

  const { data: again } = await admin
    .from('training_invites')
    .select('consumed_at, expires_at')
    .eq('id', invite!.id)
    .maybeSingle()
  if (classifyInvite(again, Date.now()) !== 'valid') return codePage('error')

  const email = (invite!.sent_to as string).trim().toLowerCase()
  const minted = await mintInviteLink(admin, email, invite!.id)
  const props = minted.ok ? minted.properties : undefined
  if (!minted.ok && minted.reason === 'account_exists') return codePage('account_exists')
  if (!props?.hashed_token) return codePage('error')

  // Authoritative check, after the credential exists and before it is handed out: an invite revoked/deleted any time up to here yields
  // no link (createUser already refused a revoke before this point, #2983). A revocation after this read is equivalent to a click that completed just before it (#2932 R4-B1).
  const { data: last } = await admin
    .from('training_invites')
    .select('consumed_at, expires_at')
    .eq('id', invite!.id)
    .maybeSingle()
  if (classifyInvite(last, Date.now()) !== 'valid') return codePage('error')

  const next = encodeURIComponent('/dashboard/training')
  return NextResponse.redirect(
    `${origin}/auth/callback?token_hash=${props.hashed_token}&type=magiclink&next=${next}&invite=${encodeURIComponent(raw)}`,
  )
}
