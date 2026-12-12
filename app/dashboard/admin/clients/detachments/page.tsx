import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { resolvePageDefaultRedirect } from '@/lib/queue-views/page-defaults'
import { requireAdmin } from '@/lib/auth'
import DetachmentsContent, { type SearchParams } from './DetachmentsContent'
import { DetachmentsListSkeleton } from './DetachmentsListSkeleton'

export const metadata = { title: 'Detachments' }

export const dynamic = 'force-dynamic'

export default async function DetachmentsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  // Auth + the default-view redirect resolve in the shell so they run
  // server-side BEFORE any HTML streams. The heavy data load (~10 DB
  // round-trips) streams inside the explicit <Suspense> boundary below —
  // a deterministic boundary rather than relying on the route loading.tsx
  // to implicitly wrap the entire async page.
  await requireAdmin()
  const params = await searchParams
  const __defaultQuery = await resolvePageDefaultRedirect('detachments', params as Record<string, string | string[] | undefined>)
  if (__defaultQuery) redirect(`/dashboard/admin/clients/detachments?${__defaultQuery}`)

  return (
    <Suspense fallback={<DetachmentsListSkeleton />}>
      <DetachmentsContent params={params} />
    </Suspense>
  )
}
