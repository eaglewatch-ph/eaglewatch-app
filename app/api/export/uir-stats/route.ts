import { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { todayPHT, phtIso } from '@/lib/datetime/pht'
import { parseUirStatsParams, previousWindow, toRpcInput } from '@/lib/uir-stats/params'
import { resolveUirStatsScope } from '@/lib/uir-stats/scope'
import { fetchUirStats, iterateUirStatsRows } from '@/lib/uir-stats/query'
import { summaryToMarkdown } from '@/lib/uir-stats/summary'
import { loadUirStatsTargets } from '@/lib/uir-stats/targets-server'
import { csvLine } from '@/lib/uir-stats/csv'

export const dynamic = 'force-dynamic'

const CSV_COLUMNS = [
  'uir_ref', 'incident_at', 'submitted_at', 'decided_at', 'status', 'risk', 'type', 'client', 'area', 'city', 'region', 'pc',
  'site', 'sa', 'guard_code', 'agency_notified', 'guard_controllable', 'photo_count', 'latitude', 'longitude',
  'turnaround_hours', 'rejection_reason', 'who', 'what', 'when', 'where', 'why', 'how', 'actions_taken',
] as const

const SCHEMA = {
  version: 1,
  summary: 'Output of public.uir_stats(p) for `current` and, when cmp=1, the immediately preceding window as `previous`.',
  csv_columns: CSV_COLUMNS,
  timestamps: 'ISO 8601 with offset; bucket keys are PHT calendar dates (first day of the period).',
  definitions: 'Each figure is computed by the public.uir_stats(p) database function; csv_columns lists the export columns in order.',
}

export async function GET(request: NextRequest) {
  let access
  try {
    access = await requireSaOrAdmin()
    const admin = await getAdminAccess()
    if (admin?.isAdmin && !canViewSection(admin, 'reports-admin')) return Response.json({ error: 'Forbidden' }, { status: 403 })
  } catch {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }
  const sp = request.nextUrl.searchParams
  const format = sp.get('format') ?? 'json'
  const params = parseUirStatsParams(sp, todayPHT())
  const scope = resolveUirStatsScope(access)
  const supabase = await createClient()
  // Same reviewer decision the page (page.tsx) and the server action (actions.ts) make.
  // Without it the export asked for every figure but never set include_reviewers, so
  // `by_reviewer` came back `[]` for admins too — an omitted section presented as a
  // genuine "no reviewers", which is worse than an error. It also gates the reviewer
  // FILTER inside toRpcInput, so a non-admin cannot narrow an export by reviewer.
  const rpcOpts = { includeReviewers: access.isAdmin }
  const input = toRpcInput(params, scope, rpcOpts)
  const stamp = todayPHT()
  const base = `uir-stats_${params.from}_${params.to}`

  if (format === 'csv') {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(encoder.encode('\uFEFF' + csvLine([...CSV_COLUMNS])))
          for await (const page of iterateUirStatsRows(supabase, input)) {
            let chunk = ''
            for (const r of page) {
              chunk += csvLine(CSV_COLUMNS.map((c) => (c === 'incident_at' || c === 'submitted_at' || c === 'decided_at') ? phtIso(r[c]) : r[c]))
            }
            controller.enqueue(encoder.encode(chunk))
          }
          controller.close()
        } catch (e) {
          controller.error(e)
        }
      },
    })
    return new Response(stream, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${base}.csv"` } })
  }

  const [current, previous] = await Promise.all([
    fetchUirStats(supabase, input),
    params.cmp ? fetchUirStats(supabase, toRpcInput({ ...params, ...previousWindow(params.from, params.to) }, scope, rpcOpts)) : Promise.resolve(null),
  ])

  if (format === 'md') {
    const targets = await loadUirStatsTargets(supabase)
    return new Response(summaryToMarkdown(current, previous, targets), { headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${base}.md"` } })
  }
  return Response.json(
    { schema: SCHEMA, generated_on: stamp, filters: Object.fromEntries(sp.entries()), current, previous },
    { headers: { 'Content-Disposition': `attachment; filename="${base}.json"` } },
  )
}
