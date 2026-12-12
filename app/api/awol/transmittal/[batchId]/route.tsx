// app/api/awol/transmittal/[batchId]/route.tsx
import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'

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
  const sb: any = createAdminClient()

  const { data: batch } = await sb.from('awol_batches')
    .select('transmittal_pdf_path, week_of').eq('id', batchId).maybeSingle()
  if (!batch?.transmittal_pdf_path) {
    return NextResponse.json({ error: 'Transmittal not yet generated' }, { status: 404 })
  }

  const { data: signed } = await sb.storage.from('awol-letters')
    .createSignedUrl(batch.transmittal_pdf_path, 600)
  if (!signed?.signedUrl) {
    return NextResponse.json({ error: 'Could not create signed URL' }, { status: 500 })
  }

  // Redirect to signed URL
  return NextResponse.redirect(signed.signedUrl)
}
