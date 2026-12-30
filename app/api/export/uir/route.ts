import { NextRequest } from 'next/server'
import ExcelJS from 'exceljs'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { buildSaScopeOr } from '@/lib/uir/queue-filters'
import { exportMediaLink } from '@/lib/storage/media-href'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

type GuardJoin = {
  id: string
  full_name: string | null
  guard_code: string | null
}

type UirRow = {
  id: string
  uir_ref: string | null
  incident_date: string
  approved_at: string | null
  risk_category: string | null
  incident_type: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  actions_taken: string | null
  agency_notified: boolean | null
  photo_urls: string[] | null
  store_id: string | null
  stores: { name: string } | null
  detachment_id: string | null
  detachments: { name: string } | null
  guards: GuardJoin | null
  guard_id: string
  approved_by: string | null
  reviewer_notes: string | null
}

function formatDate(v: string | null | undefined): string {
  if (!v) return ''
  try {
    return formatPhtDateTime(new Date(v), 'medium')
  } catch {
    return v
  }
}

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl
  const idsParam = searchParams.get('ids')
  const ids = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200) : null

  let access
  try {
    access = await requireSaOrAdmin()
    // Admins are narrowed by classification like the page each branch serves. An explicit ?ids= selection is what
    // the UIR queue (reports-sa) sends, and the Approved dashboard (reports-admin) can send it too, so either
    // section admits it. The filter branch (no ?ids=) is the Approved list across every site, and the Approved
    // page requires reports-admin, so only that section admits it. Non-admins (SA / supervisor) are authorised by
    // the role gate above, as before.
    const admin = await getAdminAccess()
    if (admin) {
      const allowed = ids && ids.length
        ? passesSectionView(admin, 'reports-sa') || passesSectionView(admin, 'reports-admin')
        : passesSectionView(admin, 'reports-admin')
      if (!allowed) return Response.json({ error: 'Forbidden' }, { status: 403 })
    }
  } catch {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }

  const status = searchParams.get('status') ?? 'approved'
  const from = searchParams.get('from')
  const to = searchParams.get('to')
  const store = searchParams.get('store')
  const risk = searchParams.get('risk')
  const guard = searchParams.get('guard')

  const supabase = await createClient()

  // The guard filter matches a typed NAME (as the UIR queue + Approved list do),
  // not an internal guard_id UUID. Filtering on the embedded guard requires an
  // inner join so the parent rows are actually narrowed — mirror the approved
  // page (app/.../uir/approved/page.tsx). Only the filter branch applies it; the
  // explicit ?ids= selection ignores the guard filter entirely.
  const filterByGuardName = !!guard && !(ids && ids.length)
  const SEL = `
    id, uir_ref, incident_date, approved_at, risk_category, incident_type,
    who_text, what_text, when_text, where_text, why_text,
    actions_taken, agency_notified, photo_urls,
    store_id, stores(name),
    detachment_id, detachments(name),
    guards:employees!guard_id${filterByGuardName ? '!inner' : ''}(id, full_name, guard_code),
    guard_id,
    approved_by,
    reviewer_notes
  `

  let rows: Record<string, unknown>[]
  if (ids && ids.length) {
    // Export an explicit selection — ignore status/date filters; keep scope so a
    // non-admin can only export UIRs they can access. Chunked to dodge URL limits.
    rows = await selectInChunks(ids, (chunk) => {
      let q = supabase.from('guard_uirs').select(SEL).in('id', chunk)
      if (!access.isAdmin) {
        // Match store OR detachment scope — many UIRs are detachment-anchored with
        // store_id NULL (buildSaScopeOr returns a zero-uuid sentinel when scope is empty).
        // Uses the viewer's full SA scope, intentionally identical to the filter
        // branch below. A head SA's scope is their whole headed client (not just their
        // own stores), so ids from any store of that client are exportable by design;
        // ids outside own + headed clients stay filtered out by the .or() below.
        // A head SA's whole-client scope rides on client_id (buildSaScopeOr) — 100+ ids would overrun the URL.
        q = q.or(buildSaScopeOr(access))
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (q as any).is('deleted_at', null)
    })
  } else {
    // Page through ALL rows — PostgREST caps a single request at 1000, so the
    // old .limit(5000) silently truncated the export. (.order('id') gives offset
    // paging a stable total order.)
    try {
      rows = await fetchAllRows<Record<string, unknown>>(() => {
        let query = (supabase as any)
          .from('guard_uirs')
          .select(SEL)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .eq('review_status', status as any)
          .is('deleted_at', null)
          .order('id', { ascending: true })

        if (!access.isAdmin) {
          // Match store OR detachment scope — many UIRs are detachment-anchored with
          // store_id NULL (buildSaScopeOr returns a zero-uuid sentinel when scope is empty).
          query = query.or(buildSaScopeOr(access))
        }

        if (from) query = query.gte('approved_at', `${from}T00:00:00+08:00`)
        if (to) query = query.lte('approved_at', `${to}T23:59:59+08:00`)
        if (store) query = query.eq('store_id', store)
        if (risk) query = query.eq('risk_category', risk)
        if (guard) query = query.ilike('guards.full_name', `%${guard}%`)

        return query
      })
    } catch (error) {
      console.error('[export/uir] DB error', { error })
      return Response.json({ error: 'Export failed' }, { status: 500 })
    }
  }

  const uirs = rows as unknown as UirRow[]

  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('UIR Export')

  sheet.columns = [
    { header: 'UIR Ref',         key: 'uir_ref',          width: 20 },
    { header: 'Incident Date',   key: 'incident_date',    width: 22 },
    { header: 'Approved At',     key: 'approved_at',      width: 22 },
    { header: 'Guard',           key: 'guard_name',       width: 25 },
    { header: 'Guard Code',      key: 'guard_code',       width: 15 },
    { header: 'Store',           key: 'store_name',       width: 30 },
    { header: 'Detachment',      key: 'detachment_name',  width: 30 },
    { header: 'Risk Category',   key: 'risk_category',    width: 15 },
    { header: 'Incident Type',   key: 'incident_type',    width: 20 },
    { header: 'Who',             key: 'who_text',         width: 40 },
    { header: 'What',            key: 'what_text',        width: 40 },
    { header: 'When',            key: 'when_text',        width: 40 },
    { header: 'Where',           key: 'where_text',       width: 40 },
    { header: 'Why',             key: 'why_text',         width: 40 },
    { header: 'Actions Taken',   key: 'actions_taken',    width: 40 },
    { header: 'Agency Notified', key: 'agency_notified',  width: 18 },
    { header: 'Photo URLs',      key: 'photo_urls',       width: 40 },
    { header: 'Reviewer Notes',  key: 'reviewer_notes',   width: 40 },
  ]

  const appOrigin = new URL(request.url).origin
  for (const u of uirs) {
    sheet.addRow({
      uir_ref:         u.uir_ref ?? '',
      incident_date:   formatDate(u.incident_date),
      approved_at:     formatDate(u.approved_at),
      guard_name:      u.guards?.full_name ?? '',
      guard_code:      u.guards?.guard_code ?? '',
      store_name:      u.stores?.name ?? '',
      detachment_name: u.detachments?.name ?? '',
      risk_category:   u.risk_category ?? '',
      incident_type:   u.incident_type ?? '',
      who_text:        u.who_text ?? '',
      what_text:       u.what_text ?? '',
      when_text:       u.when_text ?? '',
      where_text:      u.where_text ?? '',
      why_text:        u.why_text ?? '',
      actions_taken:   u.actions_taken ?? '',
      agency_notified: u.agency_notified == null ? '' : u.agency_notified ? 'Yes' : 'No',
      photo_urls:      (u.photo_urls ?? []).map((p: string) => exportMediaLink(p, appOrigin)).join(', '),
      reviewer_notes:  u.reviewer_notes ?? '',
    })
  }

  hardenWorksheet(sheet)
  const buffer = await workbook.xlsx.writeBuffer()
  const today = todayPHT()
  const fileStatus = ids && ids.length ? 'selected' : status

  return new Response(buffer as ArrayBuffer, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="UIR_${fileStatus.replace(/[^a-zA-Z0-9_-]/g, '')}_${today}.xlsx"`,
    },
  })
}
