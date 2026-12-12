import Link from 'next/link'

// Shown at the top of a client's inspection "new" form. The store picker on
// these forms hard-filters to Single Post detachments, so any ACTIVE store
// under the client that's tagged "Operational" silently drops out of the list
// (the bug that hid Abercrombie & Hollister from the Planet Sports form). This
// hint surfaces that gap: it tells the person filing why an expected store is
// missing and links an admin straight to the mis-tagged stores to fix them.
//
// Server component — no interactivity, so it renders inline in the page.

type Props = {
  /** How many active-but-not-Single-Post stores are hidden from the picker. */
  hiddenCount: number
  /** The client whose inspection form this is (for the message + deep link). */
  clientId: string
  clientName: string
}

export default function HiddenStoresHint({ hiddenCount, clientId, clientName }: Props) {
  if (hiddenCount <= 0) return null
  const noun = hiddenCount === 1 ? 'store' : 'stores'
  const verb = hiddenCount === 1 ? "isn't" : "aren't"
  return (
    <div className="mb-4 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800">
      <span aria-hidden="true" className="mt-0.5">⚠️</span>
      <div>
        <span className="font-medium">
          {hiddenCount} other {clientName} {noun} {verb} listed here
        </span>{' '}
        because {hiddenCount === 1 ? "it isn't" : "they aren't"} tagged{' '}
        <span className="font-medium">Single Post</span>. If a store you expect is
        missing, an admin can{' '}
        {/* tap-ok: inline prose link inside a sentence — a 44px box would break the paragraph's line flow */}
        <Link
          href={`/dashboard/admin/clients/detachments?status=operational&company=${clientId}`}
          className="font-medium underline hover:no-underline"
        >
          review its status
        </Link>
        .
      </div>
    </div>
  )
}
