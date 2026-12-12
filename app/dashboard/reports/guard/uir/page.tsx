import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { Button } from '@/components/ui/button'
import DraftResumePill from '@/components/forms/DraftResumePill'
import GuardUirList from './GuardUirList'
import { TAP_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Unusual Incident Reports' }


export default async function GuardUirListPage() {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Only show the logged-in guard's own UIRs
  const { data } = await (supabase as any)
    .from('guard_uirs')
    .select('id, uir_ref, incident_date, created_at, filed_at, incident_type, risk_category, review_status, reviewer_notes, rejection_reason, stores(name)')
    .eq('submitted_by', user.id)
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(100)

  const records = (data ?? []) as any[]
  const forRevisionCount = records.filter((r) => r.review_status === 'for_revision').length

  return (
    <div className="p-4 max-w-4xl mx-auto space-y-4">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">My UIR Reports</h1>
          <p className="text-sm text-gray-500 mt-0.5">Your submitted Unusual Incident Reports</p>
        </div>
        <Button asChild size="lg" className={TAP_MD}>
          {/* tap-ok: `asChild` merges the Button's TAP_MD onto this Link, so the
              rendered anchor IS the 44px target — the class just isn't written
              here for the guard to see. */}
          <Link href="/dashboard/reports/guard/uir/new">+ New UIR</Link>
        </Button>
      </div>

      <DraftResumePill formId="guard-uir" userId={user.id} resumeHref="/dashboard/reports/guard/uir/new" />

      {forRevisionCount > 0 && (
        <div className="bg-amber-50 border border-amber-300 rounded-lg p-4">
          <p className="text-sm font-medium text-amber-900">
            {forRevisionCount} UIR{forRevisionCount > 1 ? 's' : ''} need{forRevisionCount === 1 ? 's' : ''} revision
          </p>
          <p className="text-xs text-amber-700 mt-0.5">Please review and resubmit the highlighted reports below.</p>
        </div>
      )}

      <GuardUirList records={records} />
    </div>
  )
}
