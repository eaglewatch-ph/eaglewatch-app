// app/dashboard/reports/securityassistant/payroll/stats/export-pdf/route.tsx
// Serves the SA Payroll Stats roll-up PDF. Elevated (admin who can
// VIEW reports-admin) only — this is the all-SAs document. Data is recomputed server-side
// from the period param; nothing client-computed is trusted.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { createClient } from '@/lib/supabase/server'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { resolveSaViewer } from '@/lib/sa-payroll/admin-page-gate'
import { loadSaPayrollLedgersForPeriodChecked } from '@/lib/sa-payroll/ledger-batch'
import { loadWindowDmcsBySa, rollupStatusLabel, WINDOW_STATUS_TITLE, STATUS_LOAD_FAILED_NOTE } from '@/lib/sa-payroll/window-dmc'
import { ledgerToKpis, rollupAvailableKpis, hoursUnavailableNote, SETTINGS_FALLBACK_NOTE } from '@/lib/sa-payroll/stats'
import { formatMins } from '@/lib/sa-payroll/format'
import { SaPayrollStatsPdf, type SaPayrollStatsPdfRow } from '@/lib/dashboard/export/pdf/SaPayrollStatsPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const runtime = 'nodejs'

/** A failed read is retryable, never a 404 / an empty PDF: 503 with a plain sentence, uncached, and logged. */
function retryable(what: 'period' | 'roster', text: string, res: { error?: { code?: string } | null; status?: number }) {
  // Constant first argument per call site (lint:log-args), values in the object.
  if (what === 'period') console.error('[sa-payroll-stats-pdf] period lookup failed', { code: res.error?.code, status: res.status })
  else console.error('[sa-payroll-stats-pdf] SA roster read failed', { code: res.error?.code, status: res.status })
  return new NextResponse(text, { status: 503, headers: { 'Cache-Control': 'no-store' } })
}

async function handleGET(req: Request) {
  const supabase = await createClient()
  const viewer = await resolveSaViewer(supabase)
  if (!viewer) return new NextResponse('Unauthorized', { status: 401 })
  // All-SAs document: admin who can VIEW reports-admin only (owner decision
  // 2026-10-01). A supervisor (every SA carries the role) is refused.
  if (!viewer.elevated) return new NextResponse('Forbidden', { status: 403 })

  const periodId = new URL(req.url).searchParams.get('period')
  if (!periodId) return new NextResponse('Missing period', { status: 400 })
  const periodRes = await supabase
    .from('payroll_periods')
    .select('id, period_code, start_date, end_date')
    .eq('id', periodId)
    .maybeSingle<{ id: string; period_code: string; start_date: string; end_date: string }>()
  const period = periodRes.data
  // A failed lookup is unknown, not "no such period": say so and let the caller retry (503), never a 404.
  if (readFailed(periodRes)) return retryable('period', "Couldn't load payroll periods — try the export again in a moment.", periodRes)
  if (!period) return new NextResponse('Unknown period', { status: 404 })

  // Same roster + review-status queries as the stats page.
  const rosterRes = await (supabase as any)
    .from('detachment_supervisors')
    .select('position, employees!employee_id(id, full_name, employee_type)')
    .eq('position', 'Security Assistant')
  // A failed roster read is unknown: refuse (retryable) rather than render an empty-roster PDF that reads "no SAs".
  if (readFailed(rosterRes)) return retryable('roster', "Couldn't load SA assignments — try the export again in a moment.", rosterRes)
  const assignedRows = rosterRes.data
  const seen = new Set<string>()
  const saList: Array<{ id: string; full_name: string }> = []
  for (const r of (assignedRows ?? []) as any[]) {
    const e = r.employees
    if (!e || e.employee_type !== 'sa' || seen.has(e.id)) continue
    seen.add(e.id)
    saList.push({ id: e.id, full_name: e.full_name })
  }
  saList.sort((a, b) => a.full_name.localeCompare(b.full_name))
  const saIds = saList.map((s) => s.id)

  const [loaded, dmcWin] = await Promise.all([
    loadSaPayrollLedgersForPeriodChecked(supabase, {
      saIds, periodStart: period.start_date, periodEnd: period.end_date,
    }),
    loadWindowDmcsBySa(supabase, { saIds, periodStart: period.start_date, periodEnd: period.end_date }),
  ])
  // By WINDOW (twin period ids) — lib/sa-payroll/window-dmc.ts. A failed read is
  // unknown, never zero: every SA shows 'Unknown' and the PDF carries a warning line.
  // Same for the ledgers: an SA whose source read failed shows "—" (not 0h) and is left out of the totals.
  const { ledgers, incompleteSaIds, settingsFallback } = loaded
  const incomplete = new Set(incompleteSaIds)

  const kpisList = saList.map((s) => ledgerToKpis(ledgers.get(s.id)!))
  const rows: SaPayrollStatsPdfRow[] = saList.map((s, i) => {
    const k = kpisList[i]
    if (incomplete.has(s.id)) {
      return {
        name: s.full_name, duties: '—', worked: '—', regular: '—', ot: '—', idle: '—', idlePct: null,
        dayOffs: '—', coverups: '—', incomplete: '—', status: WINDOW_STATUS_TITLE[rollupStatusLabel(dmcWin, s.id)],
      }
    }
    return {
      name: s.full_name,
      duties: k.dutyCount,
      worked: formatMins(k.workedMins),
      regular: formatMins(k.regularMins),
      ot: formatMins(k.otMins),
      idle: formatMins(k.idleMins),
      idlePct: k.idlePct,
      dayOffs: k.dayOffCount,
      coverups: k.coverupCount > 0 ? `${k.coverupCount} · ${formatMins(k.coverupMins)}` : '—',
      incomplete: k.openDutyCount,
      status: WINDOW_STATUS_TITLE[rollupStatusLabel(dmcWin, s.id)],
    }
  })
  const { kpis: total, excluded } = rollupAvailableKpis(saList.map((s, i) => ({ hoursUnavailable: incomplete.has(s.id), kpis: kpisList[i] })))
  const totalsNote = excluded === saList.length && excluded > 0
    ? 'Worked — · OT — · Idle —'
    : `Worked ${formatMins(total.workedMins)} · OT ${formatMins(total.otMins)} · Idle ${total.idlePct}%${excluded > 0 ? ` · ${excluded} SA${excluded === 1 ? '' : 's'} left out (hours unavailable)` : ''}`
  const warnings = [
    dmcWin.ok ? null : STATUS_LOAD_FAILED_NOTE,
    excluded > 0 ? hoursUnavailableNote(excluded, saList.length, 'pdf') : null,
    settingsFallback ? SETTINGS_FALLBACK_NOTE : null,
  ].filter((w): w is string => w !== null)
  const generatedAt = formatPhtDateTime(new Date(), 'medium')

  const buffer = await renderToBuffer(
    <SaPayrollStatsPdf
      rows={rows}
      periodNote={`${period.period_code} (${period.start_date} → ${period.end_date})`}
      generatedAt={generatedAt}
      totalsNote={totalsNote}
      warning={warnings.length > 0 ? warnings.join(' ') : undefined}
    />,
  )
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="sa-payroll-stats-${period.period_code.replace(/[^\w-]+/g, '-')}.pdf"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a> — an unhandled throw shows
 *  Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside pdfErrorResponse). */
// authz-ok: delegates to handleGET (above), which calls resolveSaViewer (lib/sa-payroll/admin-page-gate.ts): 401 when signed out
//   and 403 unless viewer.elevated (canUseSaPayrollAdmin).
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/reports/securityassistant/payroll/stats/export-pdf', err)
  }
}
