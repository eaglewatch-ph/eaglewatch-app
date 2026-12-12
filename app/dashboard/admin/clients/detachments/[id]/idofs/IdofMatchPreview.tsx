'use client'

// app/dashboard/admin/clients/detachments/[id]/idofs/IdofMatchPreview.tsx
//
// Task 10: renders the live "posts vs IDOF" preview state IdofEntryForm
// computes (preview.ts's PreviewViewState — 'failed' / 'no-start-date' /
// 'ready'). Informational only — never disables Save. Styling (emerald =
// matches, amber = mismatch) matches ShiftDelta in
// app/dashboard/admin/clients/idof/posts-vs-idof/PostsVsIdofTable.tsx, the
// other place this same comparePostsToIdof summary renders.
import { PhtDate } from '@/components/datetime/PhtDate'
import type { PreviewViewState } from './preview'

function MutedLine({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" aria-live="polite" className="text-xs text-gray-500">
      {children}
    </p>
  )
}

export default function IdofMatchPreview({ state }: { state: PreviewViewState }) {
  if (state.kind === 'failed') {
    return <MutedLine>Couldn&apos;t load the posts comparison — the form still saves normally.</MutedLine>
  }
  if (state.kind === 'no-start-date') {
    return <MutedLine>Pick a start date to preview the posts comparison.</MutedLine>
  }

  const { preview } = state
  if (!preview.show) {
    if (preview.draftIsTemporaryOnly) {
      return <MutedLine>Temporary lines don&apos;t change the posts comparison.</MutedLine>
    }
    return null
  }

  const { now, after, afterAtStart, anchor } = preview
  const afterOk = !after.mismatch
  const nowDiffers = now.mismatch !== after.mismatch || now.summary.DS !== after.summary.DS || now.summary.NS !== after.summary.NS

  return (
    <div role="status" aria-live="polite" className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs space-y-1">
      <p className={afterOk ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
        After saving: posts vs IDOF — Day {after.summary.DS} · Night {after.summary.NS}
      </p>
      {afterAtStart && (
        <p className="text-gray-600">
          From <PhtDate ymd={anchor} />: Day {afterAtStart.summary.DS} · Night {afterAtStart.summary.NS}
        </p>
      )}
      {nowDiffers && (
        <p className="text-gray-500">
          Now: Day {now.summary.DS} · Night {now.summary.NS}
        </p>
      )}
    </div>
  )
}
