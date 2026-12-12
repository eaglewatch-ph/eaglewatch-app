import { Suspense } from 'react'
import { notFound } from 'next/navigation'
import { BackLink } from '@/components/nav/BackLink'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage } from '@/lib/auth'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { UUID_RE } from '@/lib/uuid'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { SaCoachingSection } from './SaCoachingSection'

export const metadata = { title: 'SA AI Coaching' }

export const revalidate = 30

/** One SA's AI coaching card for Critical Incidents (3d-2). Same gates as the guard history page: the section
 *  view, then SA or admin (a supervisor is refused here, not just shown an empty body). The card itself is
 *  gated again inside getSaCoaching (CI review switch + rates scope); denied and "no data" both render nothing. */
export default async function SaCoachingPage({ params }: { params: Promise<{ saId: string }> }) {
  await requireSectionViewPage('reports-sa')
  const { saId } = await params
  // A malformed id is a 404 before ANY query (it is handed to the name lookup and the coaching read).
  if (!UUID_RE.test(saId)) notFound()
  await requireSaOrAdminPage()
  const supabase = await createClient()
  const { data } = await supabase
    .from('employees')
    .select('id, full_name')
    .eq('id', saId)
    .maybeSingle<{ id: string; full_name: string | null }>()
  const name = data?.full_name ?? 'Unknown SA'

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <BreadcrumbName value={saId} label={data?.full_name} />
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">{name} — AI coaching (Critical Incidents)</h1>
          <p className="text-sm text-gray-500 mt-0.5">What the AI grammar check most often corrects in this SA&apos;s Critical Incident reports.</p>
        </div>
        <BackLink href="/dashboard/reports/securityassistant/critical-incident/stats">Back to CI Statistics</BackLink>
      </div>
      <Suspense fallback={null}>
        <SaCoachingSection saId={saId} />
      </Suspense>
    </div>
  )
}
