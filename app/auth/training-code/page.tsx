// app/auth/training-code/page.tsx
'use client'
import { Suspense } from 'react'
import { useActionState } from 'react'
import { useSearchParams } from 'next/navigation'
import {
  submitTrainingCode, requestTrainingCode,
  type CodeState, type RequestCodeState,
} from './actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'
import { INVITE_ACCOUNT_EXISTS_TEXT } from '@/lib/training/invite-landing'

// Landing-route redirect states (/auth/training-invite forwards here when the
// mint-on-click link can't complete) → a short human explanation.
const STATE_BANNERS: Record<string, string> = {
  expired: 'This invite link has expired. Ask HR to send a new one.',
  consumed: 'This invite was already used — your account is active. Sign in instead.',
  invalid: 'This invite link isn’t valid. Use the exact link from your email, or ask HR to resend.',
  error: 'The one-tap link hit a snag. Request a sign-in code below instead.',
  rate_limited: 'Too many attempts on this link. Wait a few minutes, then request a code below.',
  account_exists: INVITE_ACCOUNT_EXISTS_TEXT,
}
// States where requesting a fresh code can still succeed.
const CODE_REQUESTABLE = new Set(['', 'error', 'rate_limited'])

function TrainingCodeForm() {
  const params = useSearchParams()
  const invite = params.get('invite') ?? ''
  const urlState = params.get('state') ?? ''
  const [state, action, pending] = useActionState<CodeState, FormData>(submitTrainingCode, {})
  const [reqState, reqAction, reqPending] = useActionState<RequestCodeState, FormData>(requestTrainingCode, {})
  const banner = STATE_BANNERS[urlState]
  const canRequestCode = invite !== '' && CODE_REQUESTABLE.has(urlState)
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-4 px-6">
      <h1 className="text-xl font-semibold" style={{ color: '#4F46E5' }}>Enter your training code</h1>
      {/* Same hard blocker as the login page: submitTrainingCode() calls
          verifyOtp, which establishes a COOKIE session via @supabase/ssr. With
          cookies blocked the guard types a valid code, the server sets the
          cookie, the browser drops it, and they are bounced back to sign-in
          with no error at all. */}
      <SiteDataBlockedBanner />
      {banner && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {banner}
          {urlState === 'consumed' && (
            <>
              {' '}
              {/* tap-ok: inline prose link mid-sentence inside the state banner */}
              <a href="/login" className="font-medium underline" style={{ color: '#4F46E5' }}>Go to sign in</a>
            </>
          )}
        </p>
      )}
      <p className="text-sm text-slate-600">Type the email this was sent to and the 6-digit code from the message.</p>
      <form action={action} className="flex flex-col gap-3">
        <input type="hidden" name="invite" value={invite} />
        <input name="email" type="email" inputMode="email" autoComplete="email" required placeholder="Email"
               className={`rounded-md border px-3 py-2 text-base ${TAP_ALWAYS}`} />
        <input name="code" inputMode="numeric" pattern="\d{6}" maxLength={6} required placeholder="123456"
               className={`rounded-md border px-3 py-2 text-base tracking-[0.4em] ${TAP_ALWAYS}`} />
        {state.error && <p className="text-sm text-red-600">{state.error}</p>}
        <button disabled={pending} className={`rounded-md px-4 py-2 font-semibold text-white disabled:opacity-60 ${TAP_ALWAYS}`}
                style={{ background: '#4F46E5' }}>
          {pending ? 'Checking…' : 'Start my training'}
        </button>
      </form>
      {canRequestCode && (
        <form action={reqAction} className="flex flex-col gap-2 border-t pt-4">
          <input type="hidden" name="invite" value={invite} />
          <p className="text-sm text-slate-600">Don’t have a code? We’ll email a fresh one to the address your invite was sent to.</p>
          {reqState.error && <p className="text-sm text-red-600">{reqState.error}</p>}
          {reqState.sent ? (
            <p className="text-sm font-medium text-emerald-700">Code sent — check your inbox, then enter it above.</p>
          ) : (
            <button disabled={reqPending}
                    className={`rounded-md border px-4 py-2 font-semibold disabled:opacity-60 ${TAP_ALWAYS}`}
                    style={{ color: '#4F46E5', borderColor: '#4F46E5' }}>
              {reqPending ? 'Sending…' : 'Email me a sign-in code'}
            </button>
          )}
        </form>
      )}
    </main>
  )
}

export default function TrainingCodePage() {
  return (
    <Suspense>
      <TrainingCodeForm />
    </Suspense>
  )
}
