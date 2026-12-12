import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { recsToDdoPrintGroups } from '@/lib/ddo/print-groups'
import { getDdoSignatoryVisibility } from '@/lib/ddo/settings'
import { renderDdoPdf } from '@/lib/ddo/pdf/render'
import { loadDdoRecsByIds, loadCurrentDdoRecsForClient } from '@/lib/ddo/pdf/load'
import { parseDdoPdfQuery, ddoPdfFilename } from '@/lib/ddo/pdf/query'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function notFound(msg: string) {
  return new NextResponse(msg, { status: 404, headers: { 'Content-Type': 'text/plain' } })
}

// authz-ok: section-only by owner ruling 2026-11-05 — printing signed DDOs is the Materials section's job, and signatures are printed on every DDO. The
//   service-role read (lib/ddo/pdf/render.tsx -> lib/signatures/resolve.ts) is limited to the signature images named in the snapshots of DDOs the
//   RLS client (createClient) has already loaded; resolve.ts only accepts a validated bucket path or an own-storage URL.
export async function GET(req: NextRequest) {
  await requireAdminSection('materials')
  const supabase = await createClient()
  const today = todayPHT()
  const q = parseDdoPdfQuery(req.nextUrl.searchParams)
  const visibility = await getDdoSignatoryVisibility(supabase)

  let groups
  let filename: string
  if (q.kind === 'ids') {
    const recs = await loadDdoRecsByIds(supabase, q.ids)
    groups = recsToDdoPrintGroups(recs, q.ids, visibility)
    if (groups.length === 0) return notFound('No DDOs found.')
    filename = q.ids.length === 1
      ? ddoPdfFilename({ kind: 'single', ddoNo: groups[0].pages[0]?.ddoNo ?? q.ids[0], today })
      : ddoPdfFilename({ kind: 'batch', today })
  } else if (q.kind === 'client') {
    const bundle = await loadCurrentDdoRecsForClient(supabase, q.client)
    groups = recsToDdoPrintGroups(bundle.recs, bundle.orderedIds, visibility)
    if (groups.length === 0) return notFound(`No current DDOs for ${bundle.clientName || 'this client'}.`)
    filename = ddoPdfFilename({ kind: 'client', clientName: bundle.clientName, today })
  } else {
    return notFound('No DDOs specified.')
  }

  const buffer = await renderDdoPdf(groups)
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename.replace(/"/g, '')}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}
