'use client'

import { SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * Shown by an error boundary instead of the red "unexpected error" card when the error is a signed-out rejection
 * (lib/auth/signed-out.ts: the middleware's 401 for a server-action POST with no session). Nothing is broken: the session
 * ended. Amber like ConnectionErrorCard. "Sign in" opens /login in a NEW tab, as the note says, so Try again stays
 * available here once the user is back. /login does not read a return path (no ?next=), so none is passed.
 *
 * Used by the nested `error.tsx` boundaries (Tailwind available). `app/global-error.tsx` has no stylesheet and inlines its own.
 */
export default function SignedOutCard({ reset }: { reset: () => void }) {
  return (
    <div className="p-6">
      <div role="alert" aria-live="polite" className="max-w-2xl mx-auto bg-amber-50 border border-amber-200 rounded-lg p-6">
        <h2 className="text-lg font-semibold text-amber-900">You&apos;re signed out</h2>
        <p className="text-sm text-amber-800 mt-2">{SIGNED_OUT_NOTE}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <a
            href="/login"
            target="_blank"
            rel="noopener noreferrer"
            className={cn(TAP_MD, 'inline-flex items-center text-sm px-3 py-1.5 rounded bg-amber-600 text-white font-medium hover:bg-amber-700')}
          >
            Sign in
          </a>
          <button
            type="button"
            onClick={reset}
            className={cn(TAP_MD, 'text-sm px-3 py-1.5 rounded bg-amber-100 text-amber-900 font-medium hover:bg-amber-200')}
          >
            ↻ Try again
          </button>
        </div>
      </div>
    </div>
  )
}
