import { NextRequest } from 'next/server'
import ExcelJS from 'exceljs'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { CI_EXPORT_HEADERS, toCiExportRow, type CiExportSource } from '@/lib/reports/ci-export-row'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/** Selected-rows export ceiling — the list page loads at most 2000 incidents. */
const EXPORT_MAX_IDS = 2000

/** Role gate (SA or admin) PAIRED with the classification gate — the list page,
 *  the CI read actions and this route all answer to `reports-sa`. */
async function gateExport(): Promise<Response | null> {
  try {
    await requireSaOrAdmin()
  } catch {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return Response.json({ error: 'Forbidden' }, { status: 403 })
  return null
}

function formatDate(v: string | null): string {
  if (!v) return ''
  try {
    return formatPhtDateTime(new Date(v), 'medium')
  } catch { return v }
}

// Mirrors CODE_LABEL in components/reports/IncidentDashboard.tsx (kept there as
// 'use client'-only). Replicated here (4 entries) to avoid importing a client module.
const RISK_CODE_LABEL: Record<string, string> = {
  blue: 'Code Blue',
  red: 'Code Red',
  orange: 'Code Orange',
  green: 'Code Green',
}
function riskLabel(code: string | null): string {
  if (!code) return ''
  return RISK_CODE_LABEL[code] ?? code
}

const SEL = `
  id, incident_ref, incident_date, status, risk_category, incident_type, time_spent_mins,
  who_text, what_text, when_text, where_text, why_text, how_text,
  detachment_id, detachments(name),
  sa_id, security_assistants:employees(full_name)
`

async function workbookResponse(rows: Record<string, unknown>[], fileStatus: string): Promise<Response> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Critical Incidents')
  ws.addRow([...CI_EXPORT_HEADERS])
  ws.getRow(1).font = { bold: true }
  for (const r of rows) {
    const src = { ...r, risk_category: riskLabel(r.risk_category as string | null) } as unknown as CiExportSource
    ws.addRow(toCiExportRow(src, formatDate))
  }
  hardenWorksheet(ws)
  const buffer = await wb.xlsx.writeBuffer()
  return new Response(buffer as ArrayBuffer, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="CI_${fileStatus.replace(/[^a-zA-Z0-9_-]/g, '')}_${todayPHT()}.xlsx"`,
    },
  })
}

export async function GET(request: NextRequest) {
  const denied = await gateExport()
  if (denied) return denied

  const { searchParams } = request.nextUrl
  // Selected-rows exports moved to POST (a GET URL capped them at 200 and silently
  // dropped the rest). A tab opened before the deploy still sends ?ids= — refuse it
  // rather than fall through to the export-ALL branch below.
  if (searchParams.has('ids')) {
    return Response.json({ error: 'This export link is out of date. Reload the page and export again.' }, { status: 400 })
  }
  const status = searchParams.get('status')
  const supabase = await createClient()
  let rows: Record<string, unknown>[]
  // Page through ALL rows — PostgREST caps a single request at 1000, so the
  // old .limit(5000) silently truncated the export. (.order('id') gives offset
  // paging a stable total order.)
  try {
    rows = await fetchAllRows<Record<string, unknown>>(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = (supabase as any)
        .from('sa_critical_incidents')
        .select(SEL)
        .is('deleted_at', null)
        .order('incident_date', { ascending: false })
        .order('id', { ascending: true })
      if (status) q = q.eq('status', status)
      return q
    })
  } catch (error) {
    console.error('[export/critical-incident] DB error', { error })
    return Response.json({ error: 'Export failed' }, { status: 500 })
  }
  return workbookResponse(rows, status ?? 'all')
}

export async function POST(request: NextRequest) {
  const denied = await gateExport()
  if (denied) return denied

  let body: unknown
  try { body = await request.json() } catch { return Response.json({ error: 'Invalid request.' }, { status: 400 }) }
  const raw = (body as { ids?: unknown } | null)?.ids
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) {
    return Response.json({ error: 'Invalid request.' }, { status: 400 })
  }
  const ids = [...new Set((raw as string[]).map((s) => s.trim()).filter(Boolean))]
  if (ids.length === 0) return Response.json({ error: 'Select at least one incident to export.' }, { status: 400 })
  if (ids.length > EXPORT_MAX_IDS) {
    return Response.json({ error: `Too many incidents selected (${ids.length}). Export at most ${EXPORT_MAX_IDS} at a time.` }, { status: 413 })
  }

  const supabase = await createClient()
  let rows: Record<string, unknown>[]
  try {
    // selectAllInChunks THROWS on any chunk error — a short file would be
    // indistinguishable from a complete one.
    rows = await selectAllInChunks<Record<string, unknown>>(
      ids,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('sa_critical_incidents').select(SEL).in('id', chunk).is('deleted_at', null),
    )
  } catch (error) {
    console.error('[export/critical-incident] DB error', { error })
    return Response.json({ error: 'Export failed' }, { status: 500 })
  }
  // The rows come back in chunk/id order; the admin selected them in display order.
  const pos = new Map(ids.map((id, i) => [id, i]))
  rows.sort((a, b) => (pos.get(a.id as string) ?? 0) - (pos.get(b.id as string) ?? 0))
  return workbookResponse(rows, 'selected')
}
