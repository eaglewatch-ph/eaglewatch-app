// app/dashboard/admin/human-resources/experience/awards/certificate/route.tsx
// One-off certificate PDF for a single AWARDED milestone (?award=<uuid>).
// Only an award whose status is 'awarded' may be certified — printing a
// certificate for a milestone nobody has actually issued (pending/prepared/
// skipped) is exactly the failure mode to avoid, so that check happens
// before any rendering, with a friendly JSON error (matches the existing
// "not eligible" precedent in employees/[id]/promotion-order/download/route.tsx
// — NextResponse.json({ error }, { status }) rather than the generic
// pdfErrorResponse, which is reserved for genuinely unexpected exceptions).
//
// Gated the same way the awards worklist's own CSV/PDF exports are:
// requireAdminSection('human-resources') (view-level — this is a read/print
// action, not a lifecycle mutation).
import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { ServiceAwardCertificatePdf, type ServiceAwardCertificateData } from '@/lib/dashboard/export/pdf/ServiceAwardCertificatePdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { tierAllowsCertificate } from '../../tiers'
import { UUID_RE } from '@/lib/uuid'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Long-form date label for a DATE column (not a timestamp) — noon-anchored
 *  so the calendar day is stable across timezones, per invariant #5's
 *  documented-safe pattern. */
function longDateLabel(dateStr: string): string {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'long', day: 'numeric',
  })
}

/** PHT date label for a real timestamptz column. */
function timestampDateLabel(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'long', day: 'numeric',
  })
}

async function handleGET(req: Request): Promise<Response> {
  const access = await requireAdminSection('human-resources')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')

  const sp = new URL(req.url).searchParams
  const awardId = sp.get('award')
  if (!awardId || !UUID_RE.test(awardId)) {
    return NextResponse.json({ error: 'Missing or invalid award id' }, { status: 400 })
  }

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: award, error: awardError } = await (admin as any)
    .from('experience_milestone_awards')
    .select('id, employee_id, milestone_years, anniversary_date, status, awarded_at')
    .eq('id', awardId)
    .maybeSingle()
  if (awardError) {
    console.error('[award-certificate] award read failed', awardError)
    return NextResponse.json({ error: 'Could not load this award' }, { status: 500 })
  }
  if (!award) {
    return NextResponse.json({ error: 'Award not found' }, { status: 404 })
  }
  if (award.status !== 'awarded') {
    return NextResponse.json(
      { error: 'This milestone has not been awarded yet — only awarded milestones can be certified.' },
      { status: 409 },
    )
  }
  // Not every rung warrants a printed certificate (the 1-year rung is a
  // retention checkpoint, not a long-service honour — see tiers.ts). The UI
  // hides the link for those rungs; enforce it here too so a hand-typed or
  // bookmarked URL can't mint one.
  if (!tierAllowsCertificate(award.milestone_years as number)) {
    return NextResponse.json(
      { error: `The ${award.milestone_years}-year milestone does not carry a printed certificate.` },
      { status: 409 },
    )
  }

  // Explicit FK disambiguation: employees has two FKs into detachments
  // (detachment_id + home_detachment_id) — bare `detachments(name)` throws
  // PGRST201.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: employee, error: empError } = await (admin as any)
    .from('employees')
    .select('full_name, guard_code, detachments!detachment_id(name)')
    .eq('id', award.employee_id)
    .maybeSingle()
  if (empError) {
    console.error('[award-certificate] employee read failed', empError)
    return NextResponse.json({ error: 'Could not load the employee record' }, { status: 500 })
  }
  if (!employee) {
    return NextResponse.json({ error: 'Employee not found' }, { status: 404 })
  }

  const data: ServiceAwardCertificateData = {
    employeeName: (employee.full_name as string | null) ?? 'Unknown',
    guardCode: (employee.guard_code as string | null) ?? null,
    detachment: (employee.detachments?.name as string | undefined) ?? 'Unassigned',
    milestoneYears: award.milestone_years as number,
    anniversaryDateLabel: longDateLabel(award.anniversary_date as string),
    awardedLabel: award.awarded_at ? `Awarded ${timestampDateLabel(award.awarded_at as string)}` : 'Awarded',
    generatedAt: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' PHT',
  }

  const buffer = await renderToBuffer(<ServiceAwardCertificatePdf data={data} />)
  const safeName = data.employeeName.replace(/[\\/]/g, '-')
  const filename = `certificate-${safeName}-${data.milestoneYears}yr.pdf`

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename.replace(/"/g, '')}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a> — an unhandled throw shows
 *  Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside pdfErrorResponse). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/human-resources/experience/awards/certificate', err)
  }
}
