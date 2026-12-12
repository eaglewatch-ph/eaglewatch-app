// "Paper received for a rejected / withdrawn renewal" (plan R9-4): HR-only section under the pending list. Hidden when there is nothing
// to act on. Each row either offers the one-click carry to the guard's newer pending submission for the same document, or says to give
// the paper back to the guard. Plain data in, the (client) list does the carrying.
import { CancelledPaperList } from '@/components/doc201/PromiseControls'
import type { CancelledPaperRow } from '@/lib/doc201/copy-badges'

export default function CancelledPaperSection({ rows }: { rows: CancelledPaperRow[] }) {
  if (rows.length === 0) return null
  return (
    <section className="space-y-2" aria-labelledby="cancelled-paper-heading">
      <div>
        <h3 id="cancelled-paper-heading" className="text-sm font-semibold text-gray-900">
          Paper received for a rejected or withdrawn renewal ({rows.length})
        </h3>
        <p className="text-xs text-gray-500">
          The original is still with HR or a supervisor. Return it to the guard, or carry it to their new submission when they have resubmitted the same document.
        </p>
      </div>
      <CancelledPaperList rows={rows} />
    </section>
  )
}
