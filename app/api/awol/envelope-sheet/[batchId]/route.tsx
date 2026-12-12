// app/api/awol/envelope-sheet/[batchId]/route.tsx
import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { buildPackManifest } from '@/lib/awol/print-pack'
import { loadPackInputs } from '@/lib/awol/pack-queries'
import { EnvelopeSheetPdf } from '@/lib/awol/envelope-sheet'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

export const runtime = 'nodejs'

async function handleGET(
  _req: Request,
  { params }: { params: Promise<{ batchId: string }> }
): Promise<Response> {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return new Response('Forbidden', { status: 403 })
  }
  const { batchId } = await params

  const inputs = await loadPackInputs(batchId)
  const rows = buildPackManifest(inputs.notices, inputs.riders)
  if (!rows.length) {
    return NextResponse.json({ error: 'No notices in batch' }, { status: 404 })
  }

  const buffer = await renderToBuffer(<EnvelopeSheetPdf rows={rows} />)
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="envelope-sheet-${batchId.slice(0, 8)}.pdf"`,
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
    return pdfErrorResponse('/api/awol/envelope-sheet/[batchId]', err)
  }
}
