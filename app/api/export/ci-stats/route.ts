// app/api/export/ci-stats/route.ts
// JSON / streamed CSV / markdown export of Critical Incident Statistics
// (spec §12, Task 14). Gate mirrors the role + classification checks
// stats/actions.ts's viewGate() performs (this route inlines the same two
// checks rather than importing that function, since it lives in a 'use
// server' file) — D17a in the AMENDMENTS file: requireSaOrAdmin() would 403
// all 87 supervisors on links ReportContents.tsx already renders to every
// viewer. Delivery data is stripped for non-admins per D3/D17b via
// stripDeliveryForExport / redactCsvCellForExport — see lib/ci-stats/export.ts
// for what is and is not redacted (guard_days is NOT).
import { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { requireSaSupervisorOrAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { todayPHT, phtIso } from '@/lib/datetime/pht'
import { parseCiStatsParams, previousWindow, toRpcInput, toNowRpcInput, resolveOwnerMe } from '@/lib/ci-stats/params'
import { fetchCiStats, fetchCiStatsNow, iterateCiStatsRows } from '@/lib/ci-stats/query'
import { buildCiRpcCtx } from '@/lib/ci-stats/rpc-ctx'
import { summaryToMarkdown } from '@/lib/ci-stats/summary'
import { stripDeliveryForExport, redactCsvCellForExport } from '@/lib/ci-stats/export'
import { projectCiStatsNowForViewer } from '@/lib/ci-stats/viewer-projection'
import { CI_CSV_COLUMNS, CI_TS_COLUMNS, CI_SCHEMA } from '@/lib/ci-stats/csv-columns'
import { csvLine } from '@/lib/uir-stats/csv'
import { attachSaAiRates } from '@/lib/ci-stats/export-ai-rates'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  let isAdmin = false
  let userId = ''
  try {
    const access = await requireSaSupervisorOrAdmin()
    const admin = await getAdminAccess()
    if (admin && !passesSectionView(admin, 'reports-sa')) return Response.json({ error: 'Forbidden' }, { status: 403 })
    isAdmin = access.isAdmin
    userId = access.userId
  } catch {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }

  const sp = request.nextUrl.searchParams
  const format = sp.get('format') ?? 'json'
  // owner=me: resolve to the viewer's own id before it reaches the RPC.
  // ci_stats casts p->>'owner' to uuid — the literal "me" throws 22P02
  // (invalid input syntax for type uuid), which this route left unhandled
  // on the JSON/MD path and mid-stream on the CSV path (controller.error).
  // Not reachable by clicking inside the app, but render-personal.ts's
  // owner-digest deep link (?view=board&owner=me) teaches the idiom as a
  // URL, and a copied/bookmarked/hand-edited export link hits it. Shared
  // helper with stats/actions.ts and stats/page.tsx (lib/ci-stats/params.ts).
  const params = resolveOwnerMe(parseCiStatsParams(sp, todayPHT()), userId)
  const supabase = await createClient()
  const c = await buildCiRpcCtx(supabase)
  const input = toRpcInput(params, c)
  const base = `ci-stats_${params.from}_${params.to}`

  if (format === 'csv') {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(encoder.encode('\uFEFF' + csvLine([...CI_CSV_COLUMNS])))
          for await (const page of iterateCiStatsRows(supabase, input)) {
            let chunk = ''
            for (const r of page) {
              chunk += csvLine(CI_CSV_COLUMNS.map((col) => {
                const value = CI_TS_COLUMNS.has(col) ? phtIso(r[col]) : r[col]
                return redactCsvCellForExport(col, value, isAdmin)
              }))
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

  const [now, current, previous] = await Promise.all([
    fetchCiStatsNow(supabase, toNowRpcInput(params, c)),
    fetchCiStats(supabase, input),
    params.cmp ? fetchCiStats(supabase, toRpcInput({ ...params, ...previousWindow(params.from, params.to) }, c)) : Promise.resolve(null),
  ])

  if (format === 'md') {
    // Markdown: no change needed (D17b) — summaryToMarkdown emits no delivery text.
    return new Response(summaryToMarkdown(current, previous), { headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${base}.md"` } })
  }

  return Response.json(
    {
      schema: CI_SCHEMA,
      generated_on: todayPHT(),
      filters: Object.fromEntries(sp.entries()),
      // The board is the third payload this route hands out and the one the
      // export has always passed through raw. Identity today (ci_stats_now
      // carries no delivery data), so the `now` object is byte-for-byte
      // what it was in schema v1; what changes is that this boundary is now covered by the
      // same rule — and by the guard, which counts `fetchCiStatsNow` alongside
      // every other helper in query.ts rather than exempting it.
      now: projectCiStatsNowForViewer(now, isAdmin),
      // by_sa gains ai_checked / ai_proposed / ai_accepted for the export's own range, or nothing when the viewer is not in
      // the rates audience (getCiSaCorrectionRates gates it; denied == no data ⇒ keys omitted entirely).
      current: await attachSaAiRates(stripDeliveryForExport(current, isAdmin), { from: params.from, to: params.to }),
      previous: previous ? stripDeliveryForExport(previous, isAdmin) : null,
    },
    { headers: { 'Content-Disposition': `attachment; filename="${base}.json"` } },
  )
}
