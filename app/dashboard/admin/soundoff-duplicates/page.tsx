import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import { getAdminContext } from '@/lib/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { countDuplicateGroups, loadDuplicateGroups } from '@/lib/soundoff/duplicates'
import { planQuickRepeatDeletes } from '@/lib/soundoff/quick-repeats'
import DuplicatePairCard from './DuplicatePairCard'
import QuickRepeatsBar from './QuickRepeatsBar'

export const metadata = { title: 'Sound-off Duplicates' }


export const dynamic = 'force-dynamic'

type SearchParams = Promise<Record<string, string | string[] | undefined>>

export default async function SoundoffDuplicatesPage({ searchParams }: { searchParams: SearchParams }) {
  let ctx
  try {
    ctx = await getAdminContext()
  } catch {
    notFound()
  }
  if (!ctx.isSuperAdmin) notFound()

  if (!hasAdminClient()) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6')}>
        <h1 className="text-2xl font-bold text-gray-900">Sound-off Duplicates</h1>
        <div className="mt-4 bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-4 py-3 text-sm">
          Service-role not configured for this environment.
        </div>
      </div>
    )
  }

  const admin = createAdminClient()
  const showAll = (await searchParams).show === 'all'

  // Grouped in SQL (soundoff_duplicate_groups): the old in-JS grouping read one
  // PostgREST page — 1,000 of ~50k guard rows — so it missed most pairs.
  // Default view is the likely double submits (gap under 6h), the same set the
  // Report Tools sidebar badge counts; "all" adds the 6h+ same-day pairs.
  const [groups, counts] = await Promise.all([
    loadDuplicateGroups({ likelyOnly: !showAll }),
    countDuplicateGroups(),
  ])

  // photo_url storage convention drifted between tables: guard_soundoffs
  // stores full public URLs (legacy server-action upload), sa_soundoffs
  // stores bare paths ("soundoffs/{userId}/...jpg"). The card renders
  // <img src={photo_url}> directly, so bare paths render as broken.
  // Resolve here once so downstream is uniform.
  function resolvePhoto(p: string | null): string | null {
    if (!p) return null
    if (p.startsWith('http')) return p
    return admin.storage.from('photos').getPublicUrl(p).data.publicUrl
  }

  // Already ordered by gap (shortest first) by the function.
  const pairs = groups.map((g) => ({
    source: g.source,
    person_id: g.person_id,
    person_name: g.person_name,
    detachment_name: g.detachment_name,
    gap_seconds: g.gap_seconds,
    rows: g.soundoffs.map((r) => ({ ...r, photo_url: resolvePhoto(r.photo_url) })),
  }))

  // Pairs sent again within a minute — cleared in one click (the bar re-checks
  // this plan server-side before deleting).
  const quickRepeats = planQuickRepeatDeletes(groups)

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Sound-off Duplicates</h1>
        <p className="text-sm text-gray-500 mt-1">
          Same-person, same-type, same-shift sound-offs filed on the same Asia/Manila calendar date.
          The dedup rule (6-hour window for start/end) was added 2026-05-08; pairs filed before then
          may be either real double-submissions or two consecutive shifts that straddle midnight —
          look at the photos and locations to decide which to keep.
        </p>
        <p className="text-xs text-gray-400 mt-2">
          Pairs with a <span className="font-semibold text-amber-700">≥6h gap</span> would NOT be blocked
          by the current rule (likely two real shifts), so they are listed only under “All same-day pairs”
          and are not counted on the sidebar badge.
        </p>
      </div>

      <nav aria-label="Which pairs" className="flex flex-wrap gap-2 text-sm">
        <Link
          href="/dashboard/admin/soundoff-duplicates"
          aria-current={showAll ? undefined : 'page'}
          className={cn(TAP_MD, 'inline-flex items-center rounded-full border px-3 py-1', showAll ? 'border-gray-200 text-gray-600 hover:bg-gray-50' : 'border-blue-600 bg-blue-50 text-blue-700')}
        >
          Likely double submits (under 6h) · {counts.likely}
        </Link>
        <Link
          href="/dashboard/admin/soundoff-duplicates?show=all"
          aria-current={showAll ? 'page' : undefined}
          className={cn(TAP_MD, 'inline-flex items-center rounded-full border px-3 py-1', showAll ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-gray-200 text-gray-600 hover:bg-gray-50')}
        >
          All same-day pairs · {counts.all}
        </Link>
      </nav>

      <QuickRepeatsBar
        pairCount={new Set(quickRepeats.map((q) => q.keptId)).size}
        deleteIds={quickRepeats.map((q) => q.deleteId)}
      />

      {pairs.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-10 text-center text-sm text-gray-400">
          {showAll ? 'No duplicate pairs found. 🎉' : 'No likely double submits. 🎉'}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="text-xs text-gray-500">{pairs.length} pair{pairs.length === 1 ? '' : 's'} to review</div>
          {pairs.map((p) => (
            <DuplicatePairCard key={`${p.source}-${p.rows[0].id}`} pair={p} />
          ))}
        </div>
      )}

      <div className="text-xs text-gray-400 pt-4 border-t border-gray-100">
        <Link href="/dashboard/admin/audit-log" className={cn(TAP_MD, 'inline-flex items-center md:inline underline hover:text-gray-600')}>Audit log</Link>
        {' · '}
        Deletes from this page are recorded in the audit log under <code className="font-mono">soundoff_duplicate.resolve</code>.
      </div>
    </div>
  )
}
