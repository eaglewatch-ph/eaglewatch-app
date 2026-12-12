// app/dashboard/admin/clients/idof/(hub)/posts-vs-idof/page.tsx
//
// "Posts vs IDOF" tab — now one of the IDOF hub's five tabs (IDOF Hub A);
// the page container, h1 and tab strip all come from (hub)/layout.tsx, and
// this route's own layout.tsx carries its 'clients' gate. Every active
// detachment's posts-vs-IDOF comparison in one place, so an admin can find
// every mismatched site without opening each detachment's own
// IdofMismatchWidget banner one at a time.
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { redirectToVisibleTabIfDenied } from '../../hub-access'
import { loadPostsVsIdof } from '@/lib/post-proposals/posts-vs-idof'
import { bucketCounts, filterSites, paginate, type DarFilter, type SiteBucket, type SiteFilters } from '@/lib/post-proposals/posts-vs-idof-filter'
import { PostsVsIdofTable } from './PostsVsIdofTable'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Posts vs IDOF' }
export const dynamic = 'force-dynamic'

const PAGE_SIZE = 25
const BUCKETS: SiteBucket[] = ['mismatch', 'matches', 'not_set_up', 'no_idof']

function parseBucket(v: string | string[] | undefined): SiteBucket {
  const s = typeof v === 'string' ? v : undefined
  return (BUCKETS as string[]).includes(s ?? '') ? (s as SiteBucket) : 'mismatch'
}

function parseDar(v: string | string[] | undefined): DarFilter {
  return v === 'yes' || v === 'no' ? v : 'all'
}

export default async function PostsVsIdofPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  // Next renders a page and its layout concurrently, so this page's own gate
  // below can't rely on the layout's redirectToVisibleTabIfDenied('clients')
  // steer having already run — a reports-admin-only admin could otherwise
  // hit this page's redirect('/dashboard') before the layout ever steers them
  // to Augmentation. Call it here too, immediately before the gate.
  await redirectToVisibleTabIfDenied('clients')
  await requireAdminSection('clients')
  const params = await searchParams

  const bucket = parseBucket(params.bucket)
  const client = typeof params.client === 'string' && params.client ? params.client : null
  const dar = parseDar(params.dar)
  const q = typeof params.q === 'string' ? params.q : ''
  const page = Math.max(1, parseInt(typeof params.page === 'string' ? params.page : '1', 10) || 1)

  const today = getRequestTodayPHT()
  const allRows = await loadPostsVsIdof(today)

  const clientOptions = [...new Set(allRows.map((r) => r.client).filter((c): c is string => !!c))].sort()

  // Bucket chip counts reflect the client/DAR/search filters but NOT the
  // bucket filter itself, so switching buckets keeps the other filters'
  // counts visible instead of every non-selected chip reading 0.
  const nonBucketFilters: SiteFilters = { client, dar, q }
  const filteredByOthers = filterSites(allRows, nonBucketFilters)
  const counts = bucketCounts(filteredByOthers)

  const filtered = filterSites(filteredByOthers, { bucket })
  const { rows, totalPages, total, page: safePage } = paginate(filtered, page, PAGE_SIZE)

  const EMPTY_STATE: Record<SiteBucket, string> = {
    mismatch: 'No mismatches — every site with a permanent IDOF in force matches its posts.',
    matches: 'No matching sites under the current filters.',
    not_set_up: 'Every active site has its post pool set up.',
    no_idof: 'Every site with posts has a permanent IDOF in force.',
  }

  return (
    <div>
      <h1 className="text-xl font-semibold text-gray-900">Posts vs IDOF</h1>
      <p className="text-sm text-gray-500 mt-1 mb-4">Compared with the IDOF in force over the next 7 days.</p>

      <PostsVsIdofTable
        rows={rows}
        counts={counts}
        clients={clientOptions}
        filters={{ bucket, client, dar, q }}
        page={safePage}
        totalPages={totalPages}
        total={total}
        emptyState={EMPTY_STATE[bucket]}
      />
    </div>
  )
}
