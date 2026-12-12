// app/dashboard/admin/deployment/guard-request-calendar/page.tsx
//
// The Guard Request Calendar was consolidated into the main queue page as
// `?tab=calendar` so the three tabs (Queue / All Requests / Calendar) swap
// content without a full route navigation. This file preserves the old URL
// for anyone with a bookmark or inbound link — it permanently redirects to
// the new location, carrying over the `det` + `days` query params if any.
//
// We use a 308 (permanent) so search engines and clients update their
// cache; the old URL is gone for good.

import { permanentRedirect } from 'next/navigation'

export const metadata = { title: 'Guard Request Calendar' }


export default async function GuardRequestCalendarRedirect({
  searchParams,
}: {
  searchParams: Promise<{ det?: string; days?: string }>
}) {
  const sp = await searchParams
  const params = new URLSearchParams()
  params.set('tab', 'calendar')
  if (sp.det)  params.set('det', sp.det)
  if (sp.days) params.set('days', sp.days)
  permanentRedirect(`/dashboard/admin/deployment/guard-request?${params.toString()}`)
}
