// app/dashboard/admin/clients/idof/PostsMismatchCard.tsx
//
// "Posts ≠ IDOF" KPI card for the Command Center's Overview grid — the
// number of active detachments in loadPostsVsIdof's `mismatch` bucket,
// warn severity when > 0, linking to the Posts vs IDOF tab. Its own async
// component so page.tsx can mount it inside a <Suspense> boundary: the
// admin overview grid's first paint must never wait on a full
// posts-vs-IDOF scan. Degrades to a "—" card (never throws) on a failed
// read — an ancillary KPI, matching Doc201RollupCard / IdofMismatchWidget's
// "ancillary card, never 500s the page" precedent.
import Link from 'next/link'
import { Skeleton } from '@/components/ui/skeleton'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadPostsVsIdof } from '@/lib/post-proposals/posts-vs-idof'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Card } from './Card'

export async function PostsMismatchCard() {
  let count: number | null = null
  try {
    const rows = await loadPostsVsIdof(getRequestTodayPHT())
    count = rows.filter((r) => r.bucket === 'mismatch').length
  } catch (err) {
    console.error('[PostsMismatchCard] failed to load posts-vs-idof', err)
  }

  return (
    <Card
      title="Posts ≠ IDOF"
      value={count === null ? '—' : count.toLocaleString()}
      severity={count !== null && count > 0 ? 'warn' : 'ok'}
      hint={
        <Link
          href="/dashboard/admin/clients/idof/posts-vs-idof"
          className={cn(TAP_MD, 'inline-flex items-center underline')}
        >
          View →
        </Link>
      }
    />
  )
}

/** Same footprint as Card (title / value / hint rows) so the Overview grid
 *  doesn't jump when this card resolves. */
export function PostsMismatchCardSkeleton() {
  return (
    <div className="rounded-xl border bg-white p-4 flex flex-col gap-1">
      <Skeleton className="h-3 w-20" />
      <Skeleton className="h-7 w-10" />
      <Skeleton className="h-3 w-12" />
    </div>
  )
}

export default PostsMismatchCard
