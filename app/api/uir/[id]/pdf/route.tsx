import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { resolveSaUirReadAccess } from '@/lib/uir/read-access'
import { UirPdf } from '@/lib/uir/UirPdf'
import type { UirForCopy } from '@/lib/uir/format-uir-copy'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

// @react-pdf/renderer reads fonts/images off disk via `fs` → Node runtime only.
export const runtime = 'nodejs'

async function handleGET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  let access
  try {
    access = await requireSaOrAdmin()
  } catch {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  const { id } = await params
  const supabase = await createClient()

  const { data } = await (supabase as any)
    .from('guard_uirs')
    .select(`
      id, uir_ref, incident_date, created_at, review_status, incident_type, risk_category,
      who_text, what_text, when_text, where_text, why_text, how_text,
      actions_taken, agency_notified, guard_controllable, photo_urls,
      email_recipients, latitude, longitude, store_id, detachment_id,
      stores(name),
      detachments!detachment_id(name),
      guards:employees!guard_id(full_name, guard_code)
    `)
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle()

  if (!data) {
    return NextResponse.json({ error: 'UIR not found' }, { status: 404 })
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row = data as any

  // Scope gate — store OR detachment (the #392 invariant). A PDF route can leak
  // what a list page hid, so re-check exactly like the detail page does (own scope, or the read-only coverage arm of the
  // row-scope policy: a covering SA may download what they may read).
  const readAccess = await resolveSaUirReadAccess(supabase, access, row)
  if (readAccess === 'unavailable') {
    return NextResponse.json({ error: 'Could not check access — try again' }, { status: 503 })
  }
  if (readAccess === 'denied') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const uir: UirForCopy = {
    id: row.id,
    uir_ref: row.uir_ref ?? null,
    guard_name: row.guards?.full_name ?? null,
    guard_code: row.guards?.guard_code ?? null,
    location_name: row.detachments?.name ?? row.stores?.name ?? null,
    sa_name: null,
    review_status: row.review_status,
    risk_category: row.risk_category ?? null,
    incident_type: row.incident_type ?? null,
    incident_date: row.incident_date ?? null,
    created_at: row.created_at ?? null,
    who_text: row.who_text ?? null,
    what_text: row.what_text ?? null,
    when_text: row.when_text ?? null,
    where_text: row.where_text ?? null,
    why_text: row.why_text ?? null,
    how_text: row.how_text ?? null,
    actions_taken: row.actions_taken ?? null,
    agency_notified: row.agency_notified ?? null,
    guard_controllable: row.guard_controllable ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    email_recipients: row.email_recipients ?? null,
  }

  const photoCount = Array.isArray(row.photo_urls) ? row.photo_urls.length : 0
  const buffer = await renderToBuffer(<UirPdf uir={uir} photoCount={photoCount} />)

  const filename = `UIR ${row.uir_ref ?? row.id}.pdf`.replace(/[\\/]/g, '-')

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
    return pdfErrorResponse('/api/uir/[id]/pdf', err)
  }
}
