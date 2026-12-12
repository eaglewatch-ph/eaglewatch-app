// app/api/awol/print-pack/[batchId]/route.ts
// Combined print pack (PR10): transmittal + letters (transmittal order) +
// envelope sheet, one PDF, one print job. Error responses are short plain
// text — the link opens in a new tab.
import { NextResponse } from 'next/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { assemblePrintPack } from '@/lib/awol/print-pack-server'

export const runtime = 'nodejs'

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ batchId: string }> }
): Promise<Response> {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return new Response('Forbidden', { status: 403 })
  }
  const { batchId } = await params

  const result = await assemblePrintPack(batchId)
  if (!result.ok) return new Response(result.error, { status: result.status })

  return new NextResponse(result.buffer as unknown as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${result.filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}
