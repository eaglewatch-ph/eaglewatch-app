'use client'

// components/nav/SignOutMenuItem.tsx
//
// "Sign out" at the bottom of the account menu. Still a real
// <form action={signOutAction}>, server-rendered inside the menu's <details>,
// so it works before hydration (a native submit), and the server action keeps
// writing the audit row. Before hydration both hooks read their defaults
// (online, nothing pending), so the server and client markup match.
//
// - Offline: blocked. The server action can't reach the server, so the old
//   footer button just failed silently.
// - Reports waiting to send: asks first, never blocks. Queue items carry their
//   author's userId and run-queue only replays the signed-in user's own, so
//   they stay on this device and send at that user's next sign-in here.
// - Count not loaded yet (IndexedDB is async): re-read once before submitting,
//   rather than treating "unknown" as zero.

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { LogOut } from 'lucide-react'
import { signOutAction } from '@/app/(auth)/signout-action'
import { leaveIfAlreadySignedOut, signOutIfGated } from '@/lib/auth/already-signed-out'
import { beforeSignOut } from '@/lib/offline/clear-user-data'
import { releaseSignedOutLatch } from '@/lib/offline/notices'
import { useOnlineStatus } from '@/lib/offline/use-online-status'
import { countWaiting, useQueuePending } from '@/lib/offline/use-queue-pending'
import { TAP } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const ITEM = cn(
  'flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors',
  TAP,
)

/** `label` / `className` restyle the resting button for a page that uses this as its main action (/dashboard/moved).
 *  `next` is where the sign-in after this sign-out returns (signOutAction sanitizes it). */
export default function SignOutMenuItem({ userId, label = 'Sign out', className, next }: { userId: string; label?: string; className?: string; next?: string }) {
  const online = useOnlineStatus()
  const { pending, loaded } = useQueuePending({ userId })
  // The count we asked about. Live `pending` takes over once the hook has loaded.
  const [asked, setAsked] = useState<number | null>(null)
  const count = loaded ? pending : (asked ?? 0)
  const showConfirm = online && asked !== null && count > 0
  const signOutRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const wasConfirming = useRef(false)
  const noteId = useId()
  // A rejected sign-out is rethrown at render so the nearest error boundary shows it, as a rejecting form action did.
  const [failure, setFailure] = useState<unknown>(null)

  // Every submit that goes ahead lands here. Hydrated, the form never submits natively: tidy this phone's
  // offline data first (capped; never blocks), then call the action. A failed action releases the latch
  // beforeSignOut set, so a lie-fi failure does not block seeding until reload (F8).
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    // Read before the await: the event's form is gone once this handler returns.
    const data = new FormData(e.currentTarget)
    void (async () => {
      const attemptId = await beforeSignOut()
      try {
        await signOutAction(data)
      } catch (err) {
        // Session already gone (the middleware's 401): signed out, so go to /login. Not a failure; the latch stays set.
        // A redirect('/login') rejection (a normal sign-out) is not that: it falls through, as before.
        if (leaveIfAlreadySignedOut(err, next)) return
        if (await signOutIfGated(err, next)) return // a blocked account: the action is refused, the route is not
        releaseSignedOutLatch(attemptId)
        setFailure(err)
      }
    })()
  }

  // Move focus with the swap so it never falls to <body>: into the
  // confirmation on Cancel (the safe choice), back to the Sign out item when it
  // closes (Cancel, reports finished sending, or going offline).
  useEffect(() => {
    if (showConfirm) cancelRef.current?.focus()
    else if (wasConfirming.current) signOutRef.current?.focus()
    wasConfirming.current = showConfirm
  }, [showConfirm])

  // Re-arm once the reports have sent, so a later press asks again if new ones queue.
  useEffect(() => { if (loaded && pending === 0) setAsked(null) }, [loaded, pending])

  if (failure) throw failure

  if (!online) {
    return (
      // aria-disabled (not `disabled`) keeps it focusable, so a keyboard or
      // screen-reader user hears why they can't sign out. signOutRef here too,
      // so going offline mid-confirmation lands focus somewhere real.
      <button
        ref={signOutRef}
        type="button"
        aria-disabled="true"
        className={cn(ITEM, 'cursor-not-allowed text-gray-500')}
      >
        <LogOut className="h-5 w-5 flex-shrink-0" aria-hidden="true" />
        Offline — can&apos;t sign out
      </button>
    )
  }

  // action={signOutAction} stays so the form still works before hydration (a native submit, no tidy-up).
  return (
    <form action={signOutAction} onSubmit={onSubmit}>
      {next && <input type="hidden" name="next" value={next} />}
      {showConfirm ? (
        <div role="group" aria-label="Confirm sign out" className="space-y-2 px-3 py-2">
          <p id={noteId} className="text-sm text-amber-800">
            You have {count} {count === 1 ? 'report' : 'reports'} waiting to send. They stay on this
            device and send the next time you sign in here.
          </p>
          <div className="flex gap-2">
            <button
              ref={cancelRef}
              type="button"
              aria-describedby={noteId}
              onClick={() => setAsked(null)}
              className={cn(ITEM, 'justify-center text-gray-700 hover:bg-gray-100')}
            >
              Cancel
            </button>
            <button
              type="submit"
              aria-describedby={noteId}
              className={cn(ITEM, 'justify-center bg-red-600 text-white hover:bg-red-700')}
            >
              Sign out anyway
            </button>
          </div>
        </div>
      ) : (
        <button
          ref={signOutRef}
          type="submit"
          onClick={(e) => {
            if (loaded) {
              if (pending > 0) {
                e.preventDefault()
                setAsked(pending)
              }
              return // nothing waiting: let the form submit
            }
            e.preventDefault()
            const form = e.currentTarget.form
            void countWaiting(userId)
              // A failed IndexedDB read means nothing can be queued on this device
              // (same rule as useQueuePending).
              .catch(() => 0)
              .then((n) => (n > 0 ? setAsked(n) : form?.requestSubmit()))
          }}
          className={cn(ITEM, className ?? 'text-gray-600 hover:bg-gray-100 hover:text-gray-900')}
        >
          <LogOut className="h-5 w-5 flex-shrink-0" aria-hidden="true" />
          {label}
        </button>
      )}
    </form>
  )
}
