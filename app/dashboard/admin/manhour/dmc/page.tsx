// app/dashboard/admin/manhour/dmc/page.tsx
import { redirect } from 'next/navigation'
import { getAdminAccess, canViewSection, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { DmcListClient, type DmcDocRow, type DmcClientRow } from './DmcListClient'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'

export const metadata = { title: 'DMC' }


export const dynamic = 'force-dynamic'

export default async function DmcListPage({
  searchParams,
}: {
  searchParams: Promise<{ client?: string; period?: string; det?: string }>
}) {
  const access = await getAdminAccess()
  // DMC is the first tab of the DMC & DAR hub. The manhour layout already admitted this viewer, so one
  // who lacks only manhour-dmc is sent to the DAR tab; grants nothing (DAR has its own gate).
  if (access && !canViewSection(access, 'manhour-dmc') && canViewSection(access, 'manhour')) redirect('/dashboard/admin/manhour/dar')
  if (!access || !canViewSection(access, 'manhour-dmc')) redirect('/dashboard')

  const canWrite = canEditSection(access, 'manhour-dmc')
  const sp = await searchParams

  const supabase = await createClient()
  const sb = supabase as any

  // Fetch DMC-enabled clients
  const { data: rawClients } = await sb
    .from('clients')
    .select('id, name, signature_mode')
    .eq('is_dmc_enabled', true)
    .order('name', { ascending: true })

  const clients: DmcClientRow[] = (rawClients ?? []) as DmcClientRow[]

  // Fetch live dmc_documents — only non-voided rows
  let docsQuery = sb
    .from('dmc_documents')
    .select('id, detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, signed_pdf_path, signed_at, sign_method, detachments(name), clients(name), drift_checked_at, drift_state, drift_total_delta, drift_guard_days, drift_added, drift_removed')
    .is('voided_at', null)
    .order('period_code', { ascending: false })
    .limit(200)

  if (sp.client) docsQuery = docsQuery.eq('client_id', sp.client)
  if (sp.period) docsQuery = docsQuery.eq('period_code', sp.period)
  if (sp.det) docsQuery = docsQuery.eq('detachment_id', sp.det)

  const { data: rawDocs } = await docsQuery

  // Resolve stale flag: signed docs whose payroll period is still open are stale.
  // Collect (detachment_id → batch_id) + (batch_id, period_code) pairs for the
  // signed rows only, then do a single payroll_periods fetch.
  const signedDocs = (rawDocs ?? []).filter((d: any) => d.signed_at && d.period_code)
  const detachmentIds = [...new Set(signedDocs.map((d: any) => d.detachment_id as string))]

  let detachBatchMap: Record<string, number | null> = {}
  if (detachmentIds.length > 0) {
    // Batch-fetch detachment batch_ids (≤200 IDs, safe to .in())
    const { data: dets } = await sb
      .from('detachments')
      .select('id, batch_id')
      .in('id', detachmentIds)
    for (const d of (dets ?? [])) {
      detachBatchMap[d.id] = d.batch_id
    }
  }

  // Unique (batch_id, period_code) pairs for signed docs
  const batchPeriodPairs: Array<{ batchId: number; periodCode: string }> = []
  for (const d of signedDocs) {
    const bId = detachBatchMap[d.detachment_id]
    if (bId != null) {
      const exists = batchPeriodPairs.some(p => p.batchId === bId && p.periodCode === d.period_code)
      if (!exists) batchPeriodPairs.push({ batchId: bId, periodCode: d.period_code })
    }
  }

  // Map of "batchId:periodCode" → status
  const periodStatusMap: Record<string, string> = {}
  if (batchPeriodPairs.length > 0) {
    // Group by batch_id to avoid large IN on two columns
    const byBatch: Record<number, string[]> = {}
    for (const { batchId, periodCode } of batchPeriodPairs) {
      if (!byBatch[batchId]) byBatch[batchId] = []
      byBatch[batchId].push(periodCode)
    }
    await Promise.all(
      Object.entries(byBatch).map(async ([batchId, periodCodes]) => {
        const { data: periods } = await sb
          .from('payroll_periods')
          .select('period_code, status')
          .eq('batch_id', Number(batchId))
          .in('period_code', periodCodes)
        for (const p of (periods ?? [])) {
          periodStatusMap[`${batchId}:${p.period_code}`] = p.status
        }
      }),
    )
  }

  // Build doc rows synchronously — signed URLs are minted on click via getDmcSignedUrl
  // (avoids up to ~200 createSignedUrl calls on every SSR render of this page).
  const docs: DmcDocRow[] = (rawDocs ?? []).map((d: any) => {
    const bId = detachBatchMap[d.detachment_id]
    const periodKey = bId != null ? `${bId}:${d.period_code}` : null
    const periodStatus = periodKey ? periodStatusMap[periodKey] : null

    // Derive state
    let state: DmcDocRow['state']
    if (d.signed_at) {
      const isOpen = periodStatus === 'open' || periodStatus === null
      state = isOpen ? 'signed_stale' : (d.sign_method === 'digital' ? 'signed_digital' : 'signed_paper')
    } else if (d.pdf_path) {
      state = 'unsigned'
    } else {
      state = 'unsigned' // generated but path missing — treat as unsigned
    }

    // Raw storage path — signed URL is minted on click (signed_pdf_path takes precedence)
    const pdfPath = (d.signed_pdf_path ?? d.pdf_path) as string | null

    return {
      id: d.id as string,
      detachment_id: d.detachment_id as string,
      client_id: d.client_id as string,
      period_code: d.period_code as string,
      period_type: d.period_type as 'payroll' | 'billing' | 'beyond_12h',
      period_start: d.period_start as string,
      period_end: d.period_end as string,
      detachment_name: (d.detachments as any)?.name ?? '—',
      client_name: (d.clients as any)?.name ?? '—',
      signed_at: d.signed_at as string | null,
      sign_method: d.sign_method as 'paper' | 'digital' | null,
      state,
      pdf_path: pdfPath,
      drift_state: (d.drift_state ?? null) as DmcDocRow['drift_state'],
      drift_checked_at: d.drift_checked_at as string | null,
      drift_total_delta: d.drift_total_delta == null ? null : Number(d.drift_total_delta),
      drift_guard_days: d.drift_guard_days as number | null,
      drift_added: d.drift_added as number | null,
      drift_removed: d.drift_removed as number | null,
    }
  })

  return (
    <main className={cn(WIDE_PAGE, 'py-6')}>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold">DMC Dashboard</h1>
        <p className="text-sm text-zinc-600 mt-1">
          Detachment Manhour Chart generation and signing status across all DMC-enabled clients.
        </p>
      </header>
      <DmcListClient
        docs={docs}
        clients={clients}
        canWrite={canWrite}
        currentFilters={{ client: sp.client, period: sp.period, det: sp.det }}
      />
    </main>
  )
}
