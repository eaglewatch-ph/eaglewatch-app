'use client'

// Inline notice shown when a form restored an unsaved draft (spec §4.4/§6).
// Rendered only when restoredAt != null, which is set in a mount effect —
// so this never renders during SSR and Date.now() here can't cause a
// hydration mismatch.

interface Props {
  /** Epoch ms the draft was saved (the hook's restoredAt). */
  savedAt: number
  onDiscard: () => void
}

/** Coarse relative time — timezone-agnostic (pure epoch diff), PHT-safe. */
export function relativeTimeFromNow(savedAt: number): string {
  const mins = Math.floor((Date.now() - savedAt) / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return mins === 1 ? '1 minute ago' : `${mins} minutes ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? '1 day ago' : `${days} days ago`
}

export default function RestoredDraftBanner({ savedAt, onDiscard }: Props) {
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm text-blue-900"
    >
      <p>
        Restored your unsaved draft
        <span className="text-blue-700"> · saved {relativeTimeFromNow(savedAt)}</span>
      </p>
      <button
        type="button"
        onClick={onDiscard}
        aria-label="Discard restored draft"
        className="shrink-0 font-medium text-blue-700 underline hover:text-blue-900"
      >
        Discard
      </button>
    </div>
  )
}
