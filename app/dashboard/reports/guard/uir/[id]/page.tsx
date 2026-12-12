import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { Card, CardContent } from '@/components/ui/card'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import GuardUirReviseForm from './GuardUirReviseForm'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export const metadata = { title: 'Unusual Incident Report' }


export default async function GuardUirDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  // Read scope by role tier (isAdminRole), not the write-time-injected 'admin' role.
  const isElevated = isAdminRole(roles) || roles.some((r) => ['sa', 'supervisor'].includes(r))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query = (supabase as any)
    .from('guard_uirs')
    .select('*')
    .eq('id', id)
    .is('deleted_at', null)
  if (!isElevated) query = query.eq('submitted_by', user.id)

  const { data: uir } = await query.maybeSingle()
  if (!uir) redirect('/dashboard/reports/guard/uir')

  const isForRevision = uir.review_status === 'for_revision'
  const isRejected = uir.review_status === 'rejected'

  return (
    <div className="p-4 max-w-2xl mx-auto space-y-4">
      <BreadcrumbName value={id} label={uir.uir_ref} />
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">{uir.uir_ref ?? 'Unusual Incident Report'}</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            <PhtDateTime value={new Date(uir.incident_date)} preset="medium" />
            {' · '}{(uir as any).stores?.name}
          </p>
        </div>
        <ReportStatusBadge value={uir.review_status} />
      </div>

      {isForRevision && uir.reviewer_notes && (
        <Card className="border-amber-300 bg-amber-50">
          <CardContent className="pt-4">
            <p className="text-sm font-semibold text-amber-900">SA Reviewer Notes</p>
            <p className="text-sm text-amber-800 mt-1 whitespace-pre-wrap">{uir.reviewer_notes}</p>
            <p className="text-xs text-amber-600 mt-2">Please edit the report below and resubmit.</p>
          </CardContent>
        </Card>
      )}

      {isForRevision && !uir.reviewer_notes && (
        <Card className="border-amber-300 bg-amber-50">
          <CardContent className="pt-4">
            <p className="text-sm font-semibold text-amber-900">This report has been sent back for revision.</p>
            <p className="text-xs text-amber-600 mt-1">Please edit the fields below and resubmit.</p>
          </CardContent>
        </Card>
      )}

      {isRejected && (
        <Card className="border-red-300 bg-red-50">
          <CardContent className="pt-4">
            <p className="text-sm font-semibold text-red-900">This report has been rejected.</p>
            {uir.rejection_reason && (
              <p className="text-sm text-red-800 mt-1 whitespace-pre-wrap">{uir.rejection_reason}</p>
            )}
          </CardContent>
        </Card>
      )}

      {isForRevision ? (
        <GuardUirReviseForm uir={uir as any} userId={user.id} />
      ) : (
        <Card>
          <CardContent className="pt-4 space-y-4">
            {/* Read-only view of the UIR fields */}
            {[
              ['Incident Type', uir.incident_type],
              ['Risk Category', uir.risk_category],
              ['Who', uir.who_text],
              ['What', uir.what_text],
              ['When', uir.when_text],
              ['Where', uir.where_text],
              ['Why', uir.why_text],
              ['How', uir.how_text],
              ['Actions Taken', uir.actions_taken],
            ].map(([label, value]) => value ? (
              <div key={label as string}>
                <p className="text-xs font-medium text-gray-500 uppercase tracking-wide">{label}</p>
                <p className="text-sm text-gray-900 mt-0.5 whitespace-pre-wrap">{value}</p>
              </div>
            ) : null)}
            {uir.revision_count > 0 && (
              <p className="text-xs text-gray-400">Revised {uir.revision_count} time{uir.revision_count > 1 ? 's' : ''}</p>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
