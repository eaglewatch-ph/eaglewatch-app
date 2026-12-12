'use client'

import { Component, createContext, Suspense, use, useContext } from 'react'

// "Reused photo" badge of the sound-off card. The DMC path precomputes `photoReused` on each summary; the per-client
// Sound-off pages instead stream the flagged ids as a promise (so the grid never waits on the reuse check) and hand it to
// the card through this context. Only the badge spot suspends: it sits in its own <Suspense>, so the card and the grid
// render at once and the badge appears when the ids arrive. The loader resolves a failed read to [], but on the client
// the promise can still reject when the stream is cut before the ids arrive; the badge is advisory, so an error boundary
// around it renders nothing instead of letting use() take the page down.

const ReusedPhotoIdsContext = createContext<Promise<string[]> | null>(null)

export function ReusedPhotoIdsProvider({ ids, children }: { ids?: Promise<string[]>; children: React.ReactNode }) {
  if (!ids) return <>{children}</>
  return <ReusedPhotoIdsContext.Provider value={ids}>{children}</ReusedPhotoIdsContext.Provider>
}

function Badge() {
  return (
    <span
      className="inline-block text-[10px] font-semibold uppercase tracking-wide bg-amber-100 text-amber-900 border border-amber-300 rounded px-1.5 py-0.5"
      title="This photo is also on another sound-off by this guard — it may have been carried over instead of taken fresh."
    >
      ⚠ Reused photo
    </span>
  )
}

// A fresh promise (refreshed data reaching an already open card) clears the failure, so a later successful check still shows.
class BadgeBoundary extends Component<{ ids: Promise<string[]>; children: React.ReactNode }, { failed: boolean; ids: Promise<string[]> }> {
  state = { failed: false, ids: this.props.ids }
  static getDerivedStateFromProps(props: { ids: Promise<string[]> }, state: { ids: Promise<string[]> }) {
    return props.ids === state.ids ? null : { failed: false, ids: props.ids }
  }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? null : this.props.children }
}

function StreamedBadge({ soundoffId, ids }: { soundoffId: string; ids: Promise<string[]> }) {
  return use(ids).includes(soundoffId) ? <Badge /> : null
}

export default function ReusedPhotoBadge({ soundoffId, photoReused }: { soundoffId: string; photoReused?: boolean }) {
  const streamed = useContext(ReusedPhotoIdsContext)
  if (photoReused) return <Badge />
  if (!streamed) return null
  return (
    <BadgeBoundary ids={streamed}>
      <Suspense fallback={null}>
        <StreamedBadge soundoffId={soundoffId} ids={streamed} />
      </Suspense>
    </BadgeBoundary>
  )
}
