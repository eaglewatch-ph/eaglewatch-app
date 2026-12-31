'use client'

import { useState, type FormEvent } from 'react'
import { signOutAction } from '@/app/(auth)/signout-action'
import { leaveIfAlreadySignedOut, signOutIfGated } from '@/lib/auth/already-signed-out'
import { beforeSignOut } from '@/lib/offline/clear-user-data'
import { releaseSignedOutLatch } from '@/lib/offline/notices'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function SignOutButton({ label = 'Sign out' }: { label?: string }) {
  // A rejected sign-out is rethrown at render so the nearest error boundary shows it, as a rejecting form action did.
  const [failure, setFailure] = useState<unknown>(null)
  if (failure) throw failure

  // Hydrated, the form never submits natively: tidy this phone's offline data (capped; never blocks), drop the AI
  // wording switch cache (per tab, not per user), then call the action. A failed action releases the sign-out latch (F8).
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    void (async () => {
      const attemptId = await beforeSignOut()
      try {
        await signOutAction()
      } catch (err) {
        // Session already gone (the middleware's 401): signed out, so go to /login. Not a failure; the latch stays set.
        // A redirect('/login') rejection (a normal sign-out) is not that: it falls through, as before.
        if (leaveIfAlreadySignedOut(err)) return
        if (await signOutIfGated(err)) return // a blocked account: the action is refused, the route is not
        releaseSignedOutLatch(attemptId)
        setFailure(err)
      }
    })()
  }

  return (
    // action={signOutAction} stays so the form still works before hydration (a native submit, no tidy-up).
    <form action={signOutAction} onSubmit={onSubmit}>
      <button
        type="submit"
        className={`text-sm text-gray-500 hover:text-gray-700 underline ${TAP_ALWAYS}`}
      >
        {label}
      </button>
    </form>
  )
}
