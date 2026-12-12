// app/notifications/unsubscribe/page.tsx
//
// Public unsubscribe landing page reached from the email footer.
// Lives OUTSIDE /dashboard so it works without auth — the signed token
// in `?t=` is the credential.
//
// UX: GET renders a preview ("Unsubscribe from <kind>?") with a Confirm
// button. The actual prefs flip only happens on POST (form submit). This
// matters because email scanners (Gmail prefetch, Outlook Safe Links,
// corporate spam filters) GET every link in an email to scan it — if we
// flipped prefs on GET, those scanners would silently unsubscribe every
// recipient before they ever clicked. So GET has no side effects; POST
// does the work; after success we redirect back to ?done=1 to show the
// confirmation. The "Re-subscribe in preferences" link survives the
// round-trip because we still have the token in the URL.

import Link from 'next/link'
import { performUnsubscribe } from './actions'
import { verifyUnsubscribeToken, UNSUBSCRIBE_ALL } from '@/lib/notifications/unsubscribe-tokens'
import { KIND_LABELS, OPTIONAL_NOTIFICATIONS, type NotificationKind } from '@/lib/guard-requests/types'

export const metadata = { title: 'Unsubscribe' }


// Disable static rendering — every request is dynamic, the token is
// per-recipient.
export const dynamic = 'force-dynamic'

export default async function UnsubscribePage({
  searchParams,
}: {
  searchParams: Promise<{ t?: string; done?: string; err?: string }>
}) {
  const sp = await searchParams
  const token = sp.t
  const done = sp.done === '1'
  const err = sp.err

  if (!token) {
    return (
      <Layout>
        <Title>Missing unsubscribe link</Title>
        <Body>
          This page needs a valid unsubscribe token. Open the link from an
          Eaglewatch notification email and try again.
        </Body>
      </Layout>
    )
  }

  const decoded = verifyUnsubscribeToken(token)
  if (!decoded) {
    return (
      <Layout>
        <Title>Invalid or expired link</Title>
        <Body>
          This unsubscribe link is no longer valid. You can manage
          notifications from your account preferences.
        </Body>
        <p className="mt-4 text-sm">
          <Link href="/dashboard/settings" className="text-blue-700 hover:underline">
            Open notification preferences
          </Link>
        </p>
      </Layout>
    )
  }

  const isAll = decoded.kind === UNSUBSCRIBE_ALL
  const kindLabel = isAll
    ? 'all optional notifications'
    : (KIND_LABELS[decoded.kind as NotificationKind] ?? decoded.kind)

  // POST-side error surfaced via ?err=... (the action redirects back here
  // with an error code rather than throwing — keeps the no-JS flow clean).
  if (err) {
    const message =
      err === 'mandatory'
        ? 'This is a required notification and cannot be turned off.'
        : err === 'config'
          ? 'Server is not configured to process unsubscribe links.'
          : 'Something went wrong while updating your preferences.'
    return (
      <Layout>
        <Title>Unable to unsubscribe</Title>
        <Body>{message}</Body>
        <p className="mt-4 text-sm">
          <Link href="/dashboard/settings" className="text-blue-700 hover:underline">
            Open notification preferences instead
          </Link>
        </p>
      </Layout>
    )
  }

  if (done) {
    return (
      <Layout>
        <Title>You&apos;re unsubscribed</Title>
        <Body>
          We&apos;ll stop sending you emails for: <strong>{kindLabel}</strong>.
        </Body>
        <Body>
          Required Eaglewatch notifications (approvals, flagged requests,
          new queue items) will still send — those are operational and
          can&apos;t be turned off.
        </Body>
        <p className="mt-6 text-sm">
          Changed your mind?{' '}
          <Link
            href={`/dashboard/settings?from=${encodeURIComponent(
              isAll ? UNSUBSCRIBE_ALL : (decoded.kind as NotificationKind),
            )}`}
            className="text-blue-700 hover:underline"
          >
            Re-subscribe in preferences
          </Link>
        </p>
      </Layout>
    )
  }

  // Mandatory-kind preview: don't even render the Confirm button — show
  // the same message the POST path would have produced. Belt-and-
  // suspenders alongside the actions.ts check.
  const isMandatory =
    !isAll && !OPTIONAL_NOTIFICATIONS.has(decoded.kind as NotificationKind)
  if (isMandatory) {
    return (
      <Layout>
        <Title>Required notification</Title>
        <Body>
          <strong>{kindLabel}</strong> is a required Eaglewatch
          notification and cannot be turned off.
        </Body>
        <p className="mt-4 text-sm">
          <Link href="/dashboard/settings" className="text-blue-700 hover:underline">
            View notification preferences
          </Link>
        </p>
      </Layout>
    )
  }

  // Default: GET preview with Confirm button. No side effects yet.
  return (
    <Layout>
      <Title>Unsubscribe?</Title>
      <Body>
        This will unsubscribe you from <strong>{kindLabel}</strong>.
      </Body>
      <Body>
        You can re-enable it any time from your notification preferences.
      </Body>
      <form action={performUnsubscribe} method="post" className="mt-5 flex flex-wrap gap-2">
        <input type="hidden" name="token" value={token} />
        <button
          type="submit"
          className="px-4 py-2 rounded bg-rose-600 text-white text-sm font-medium hover:bg-rose-700"
        >
          Confirm unsubscribe
        </button>
        <Link
          href="/dashboard/settings"
          className="px-4 py-2 rounded border border-slate-300 text-sm hover:bg-slate-50"
        >
          Cancel
        </Link>
      </form>
    </Layout>
  )
}

function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-dvh bg-slate-50 flex items-start justify-center p-6">
      <div className="max-w-lg w-full bg-white rounded-lg shadow-sm border border-slate-200 p-6 mt-16">
        {children}
      </div>
    </div>
  )
}

function Title({ children }: { children: React.ReactNode }) {
  return <h1 className="text-xl font-bold text-slate-900 mb-3">{children}</h1>
}

function Body({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-slate-700 mb-2 leading-relaxed">{children}</p>
}
