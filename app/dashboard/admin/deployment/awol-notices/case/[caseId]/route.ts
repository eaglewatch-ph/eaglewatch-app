// app/dashboard/admin/deployment/awol-notices/case/[caseId]/route.ts
//
// State-aware AWOL-case resolver (PR11): the Discipline workbench links here
// by awol_cases.id; we look up the case and 307 to the right tab (Review /
// Active / Resolved) via awolCaseHref. Gated like the letter signed-URL
// actions: deployment-section VIEW access.
import { NextResponse } from 'next/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { awolCaseHref } from '@/lib/awol/links'

export async function GET(
  req: Request,
  { params }: { params: Promise<{ caseId: string }> }
): Promise<Response> {
  // On any failure (no access, missing case, DB error) redirect the user back
  // to the discipline workbench they came from rather than dead-ending on a
  // bare error page — the "Source: AWOL case →" link is a same-tab navigation.
  const workbench = new URL('/dashboard/admin/discipline-cases', req.url)

  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return NextResponse.redirect(workbench)
  }

  const { caseId } = await params
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sbAdmin: any = createAdminClient()
  const { data: c, error } = await sbAdmin
    .from('awol_cases')
    .select('employee_id, confirmed_at, closed_at')
    .eq('id', caseId)
    .maybeSingle()
  if (error || !c) {
    if (error) console.error('[awol-case-redirect] lookup failed', error)
    return NextResponse.redirect(workbench)
  }

  const href = awolCaseHref(c.employee_id, { confirmedAt: c.confirmed_at, closedAt: c.closed_at })
  return NextResponse.redirect(new URL(href, req.url), 307)
}
