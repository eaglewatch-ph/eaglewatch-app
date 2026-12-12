import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { resolveCertificateTarget } from '@/app/dashboard/training/loader'
import { loadModuleCertificate, loadCurriculumCertificate } from '@/lib/training/certificate-data'
import { certFilename } from '@/lib/training/certificate'
import TrainingCertificatePdf from '@/lib/training/TrainingCertificatePdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'

// @react-pdf/renderer reads fonts/images off disk → Node runtime required.
export const runtime = 'nodejs'

async function handleGET(
  req: Request,
  { params }: { params: Promise<{ scope: string; id: string }> },
): Promise<Response> {
  const { scope, id } = await params
  if (scope !== 'module' && scope !== 'curriculum') {
    return NextResponse.json({ error: 'Unknown certificate type' }, { status: 404 })
  }

  // Gate: own employee, or ?as=<id> when the viewer is an admin (My-Records gate).
  const as = new URL(req.url).searchParams.get('as') ?? undefined
  const employeeId = await resolveCertificateTarget(as)
  if (!employeeId) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const data =
    scope === 'module'
      ? await loadModuleCertificate(employeeId, id)
      : await loadCurriculumCertificate(employeeId, id)
  if (!data) {
    return NextResponse.json({ error: 'No completed certificate for this item' }, { status: 404 })
  }

  // Paper trail: certificates are HR-issued, so record who printed whose.
  // After the gate + load succeed (an attempt that 404s isn't a print).
  await logAuditEvent({
    action: AUDIT_ACTIONS.training.certificate_print,
    resourceType: 'employees',
    resourceId: employeeId,
    metadata: { scope, subject_id: id, subject_title: data.subjectTitle, serial: data.serial },
    request: req,
  })

  const buffer = await renderToBuffer(<TrainingCertificatePdf data={data} />)
  const filename = certFilename(data.subjectTitle, data.recipient.fullName, data.serial)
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
// authz-ok: delegates to resolveCertificateTarget (app/dashboard/training/loader.ts), which returns null (-> 404) unless the viewer is admin tier
//   (resolveViewer, same file); handleGET reads nothing before that gate.
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/training/certificate/[scope]/[id]', err)
  }
}
