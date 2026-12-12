import { NextResponse, type NextRequest } from 'next/server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { recsToDdoPrintGroups, type DdoPrintRec } from '@/lib/ddo/print-groups'
import { getDdoSignatoryVisibility } from '@/lib/ddo/settings'
import { renderDdoPdf } from '@/lib/ddo/pdf/render'
import { loadDdoRecsByIds } from '@/lib/ddo/pdf/load'
import { parseDdoPdfQuery, ddoPdfFilename } from '@/lib/ddo/pdf/query'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function notFound(msg: string) {
  return new NextResponse(msg, { status: 404, headers: { 'Content-Type': 'text/plain' } })
}

export async function GET(req: NextRequest) {
  const access = await requireSupervisorOrAdmin()
  const q = parseDdoPdfQuery(req.nextUrl.searchParams)
  if (q.kind !== 'ids') return notFound('No DDO specified.')

  const supabase = await createClient()
  const recs = await loadDdoRecsByIds(supabase, q.ids)

  // IDOR guard: only DDOs for detachments the caller can access (admins see all).
  const allowed = new Set(access.detachmentIds)
  const scoped = (recs as (DdoPrintRec & { detachment_id: string })[]).filter(
    (r) => access.isAdmin || allowed.has(r.detachment_id),
  )
  const visibility = await getDdoSignatoryVisibility(supabase)
  const groups = recsToDdoPrintGroups(scoped, q.ids, visibility)
  if (groups.length === 0) return notFound('No DDO found.')

  const today = todayPHT()
  const filename = q.ids.length === 1
    ? ddoPdfFilename({ kind: 'single', ddoNo: groups[0].pages[0]?.ddoNo ?? q.ids[0], today })
    : ddoPdfFilename({ kind: 'batch', today })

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
