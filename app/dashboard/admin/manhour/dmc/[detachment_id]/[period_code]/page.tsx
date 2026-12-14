// app/dashboard/admin/manhour/dmc/[detachment_id]/[period_code]/page.tsx
import { redirect } from 'next/navigation'
import { getAdminAccess, canViewSection, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { computePreflight } from '@/lib/dmc/preflight'
import { findOpenSession } from '@/lib/soundoff/pair'
import type { SoundoffRowMin } from '@/lib/soundoff/pair'
import { SingleDmcClient } from './SingleDmcClient'
import { DmcScanHistory, type DmcScanHistoryRow } from './DmcScanHistory'
import { buildScanHistoryRows, type ScanRecord, type VoidedSheet } from './scan-history-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { DmcPeriodType } from '@/lib/dmc/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { detachmentNameForTitle } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestNow } from '@/lib/datetime/request-now'

export async function generateMetadata({ params }: { params: Promise<{ detachment_id: string }> }) {
  const { detachment_id } = await params
  const name = await detachmentNameForTitle(detachment_id)
  return { title: name ? `DMC — ${name}` : 'DMC' }
}


export const dynamic = 'force-dynamic'

export type DmcDocVariant = {
  id: string
  period_type: DmcPeriodType
  pdf_path: string | null
  signed_pdf_path: string | null
  signed_at: string | null
  signed_by_name: string | null
  sign_method: 'paper' | 'digital' | null
  pdf_url: string | null
  signed_pdf_url: string | null
}

export type DmcTokenStatus = {
  last_seen_at: string | null
  expires_at: string
  revoked_at: string | null
} | null

export default async function SingleDmcPage({
  params,
}: {
  params: Promise<{ detachment_id: string; period_code: string }>
}) {
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'manhour-dmc')) redirect('/dashboard')

  const canWrite = canEditSection(access, 'manhour-dmc')
  const { detachment_id: detachmentId, period_code: periodCode } = await params

  const supabase = await createClient()
  const sb = supabase as any
  const admin = createAdminClient()

  // Resolve detachment
  const { data: det } = await sb
    .from('detachments')
    .select('id, name, client_id, batch_id, dmc_signatory_name, dmc_signatory_title')
    .eq('id', detachmentId)
    .maybeSingle()

  if (!det) {
    return (
      <main className={cn(DOCUMENT_PAGE, 'py-6')}>
        <p className="text-rose-700 text-sm">Detachment not found: {detachmentId}</p>
      </main>
    )
  }

  // Resolve client
  const { data: client } = await sb
    .from('clients')
    .select('id, name, signature_mode, dmc_portal_email, dmc_portal_signatory_name, is_dmc_enabled')
    .eq('id', det.client_id)
    .maybeSingle()

  if (!client) {
    return (
      <main className={cn(DOCUMENT_PAGE, 'py-6')}>
        <p className="text-rose-700 text-sm">Client not found for detachment.</p>
      </main>
    )
  }

  // A store with no payroll batch can never resolve a period: say so in plain words and point at the fix.
  if (!det.batch_id) {
    return (
      <main className={cn(DOCUMENT_PAGE, 'py-6')}>
        <div className="rounded-lg border border-zinc-200 bg-white p-6 space-y-2">
          <h1 className="text-xl font-semibold">{det.name}</h1>
          <p className="text-sm text-zinc-500 font-medium">{client.name}</p>
          <div className="mt-4 p-4 rounded bg-amber-50 border border-amber-200 text-amber-800 text-sm">
            This store has no payroll batch, so its DMC period can&apos;t be found. Set a payroll batch in the store&apos;s settings.
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <a
              href={`/dashboard/admin/clients/detachments/${det.id}?tab=dar`}
              className={cn('text-sm text-blue-600 hover:underline inline-flex items-center', TAP_MD)}
            >
              Open store settings
            </a>
            <a
              href="/dashboard/admin/manhour/dmc"
              className={cn('text-sm text-blue-600 hover:underline inline-flex items-center', TAP_MD)}
            >
              ← Back to DMC dashboard
            </a>
          </div>
        </div>
      </main>
    )
  }

  // Resolve period via detachment's batch_id
  const { data: period } = det.batch_id
    ? await sb
        .from('payroll_periods')
        .select('period_code, start_date, end_date, status')
        .eq('batch_id', det.batch_id)
        .eq('period_code', periodCode)
        .maybeSingle()
    : { data: null }

  if (!period) {
    return (
      <main className={cn(DOCUMENT_PAGE, 'py-6')}>
        <div className="rounded-lg border border-zinc-200 bg-white p-6 space-y-2">
          <h1 className="text-xl font-semibold">{det.name}</h1>
          <p className="text-sm text-zinc-500 font-medium">{client.name}</p>
          <div className="mt-4 p-4 rounded bg-amber-50 border border-amber-200 text-amber-800 text-sm">
            Period <code className="font-mono">{periodCode}</code> not found for this
            detachment's payroll batch. Check that the period is seeded for batch {det.batch_id ?? '(unknown)'}.
          </div>
          <a
            href="/dashboard/admin/manhour/dmc"
            className={cn('text-sm text-blue-600 hover:underline inline-flex items-center', TAP_MD)}
          >
            ← Back to DMC dashboard
          </a>
        </div>
      </main>
    )
  }

  const start: string = period.start_date
  const end: string = period.end_date
  const periodStatus: string = period.status

  // Fetch existing live dmc_documents for all variants at (detachment_id, period_code)
  const { data: rawDocs, error: docsErr } = await sb
    .from('dmc_documents')
    .select('id, period_type, pdf_path, signed_pdf_path, signed_at, signed_by_name, sign_method')
    .eq('detachment_id', detachmentId)
    .eq('period_code', periodCode)
    .is('voided_at', null)

  // Build signed URLs for each doc variant (admin client, server-side)
  const variants: DmcDocVariant[] = await Promise.all(
    (rawDocs ?? []).map(async (d: any) => {
      let pdf_url: string | null = null
      let signed_pdf_url: string | null = null

      if (d.pdf_path) {
        const { data } = await admin.storage.from('dmc-documents').createSignedUrl(d.pdf_path, 3600)
        pdf_url = data?.signedUrl ?? null
      }
      if (d.signed_pdf_path) {
        const { data } = await admin.storage.from('dmc-documents').createSignedUrl(d.signed_pdf_path, 3600)
        signed_pdf_url = data?.signedUrl ?? null
      }

      return {
        id: d.id,
        period_type: d.period_type as DmcPeriodType,
        pdf_path: d.pdf_path,
        signed_pdf_path: d.signed_pdf_path,
        signed_at: d.signed_at,
        signed_by_name: d.signed_by_name,
        sign_method: d.sign_method,
        pdf_url,
        signed_pdf_url,
      }
    }),
  )

  // Signed-copy history of every sheet of this store and period, live or redone (#2508): newest first, a one-hour link per file like the sheets above.
  // A redone sheet is voided, never deleted, and its signed copies stay (the owner decided old scans are never removed), so they are read too.
  const { data: rawVoided, error: voidedErr } = await sb
    .from('dmc_documents')
    .select('id, period_type, voided_at')
    .eq('detachment_id', detachmentId)
    .eq('period_code', periodCode)
    .not('voided_at', 'is', null)
  const voidedSheets: VoidedSheet[] = (rawVoided ?? []) as VoidedSheet[]
  const sheetIds = [...(rawDocs ?? []).map((d: any) => d.id as string), ...voidedSheets.map((d) => d.id)]
  let rawScans: ScanRecord[] = []
  let scansErr = false
  try {
    // chunked + paged (h12/h18): a redo adds a voided row each time, so the id list is not bounded; any chunk error throws, never a shorter list
    rawScans = await selectAllInChunks<ScanRecord>(sheetIds, (chunk) =>
      sb.from('dmc_signed_scans').select('id, document_id, path, signed_by_name, signed_at, sign_method, source, uploaded_at').in('document_id', chunk))
  } catch {
    scansErr = true
  }
  const urlByPath = new Map<string, string | null>()
  await Promise.all(
    rawScans.map(async (r) => {
      const { data } = await admin.storage.from('dmc-documents').createSignedUrl(r.path, 3600)
      urlByPath.set(r.path, data?.signedUrl ?? null)
    }),
  )
  const scanHistory: DmcScanHistoryRow[] = buildScanHistoryRows({
    scans: rawScans,
    liveSheets: variants.map((v) => ({ id: v.id, period_type: v.period_type, signed_pdf_path: v.signed_pdf_path })),
    voidedSheets,
    urlByPath,
  })

  // Compute preflight facts — parallelise the DB queries (incl. latest sign token)
  const [
    { count: violationCount },
    { count: manualEditCount },
    { count: beyondTwelveCount },
    { data: rawSoundoffs },
    { data: rawToken },
  ] = await Promise.all([
    sb
      .from('biometric_violations')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .gte('work_date', start)
      .lte('work_date', end)
      .neq('status', 'resolved'),
    sb
      .from('dtr_entries')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .gte('work_date', start)
      .lte('work_date', end)
      .not('manually_edited_by', 'is', null)
      .neq('source', 'soundoff'),
    sb
      .from('dtr_entries')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .gte('work_date', start)
      .lte('work_date', end)
      .gt('hours_rendered', 12),
    // Fetch guard_soundoffs for pairing — all rows in the period for this
    // detachment so we can detect guards with an unclosed Start session.
    sb
      .from('guard_soundoffs')
      .select('id, type, shift, hours_rendered, photo_url, latitude, longitude, submitted_at, updated_at, submitted_by, detachment_id, guard_id')
      .eq('detachment_id', detachmentId)
      .is('deleted_at', null)
      .gte('submitted_at', phtDayBoundsUtc(start).gteUtc)
      .lte('submitted_at', phtDayBoundsUtc(end).lteUtc)
      .order('submitted_at', { ascending: true }),
    // Fetch the latest signing token row for this (client, period) — for the status indicator. Never selects `token`: the column is not readable by any session (#2938).
    sb
      .from('dmc_sign_tokens')
      .select('last_seen_at, expires_at, revoked_at')
      .eq('client_id', det.client_id)
      .eq('period_code', periodCode)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])

  // Count guards with an unclosed sound-off session within the period.
  // Group rows by guard_id (ascending, already ordered), apply findOpenSession per guard.
  const byGuard = new Map<string, SoundoffRowMin[]>()
  for (const r of (rawSoundoffs ?? []) as Array<{ id: string; type: string; shift: string | null; hours_rendered: number | null; photo_url: string | null; latitude: number | null; longitude: number | null; submitted_at: string; updated_at: string | null; detachment_id: string | null; submitted_by: string; guard_id: string }>) {
    const key = r.guard_id
    if (!byGuard.has(key)) byGuard.set(key, [])
    byGuard.get(key)!.push({
      id: r.id,
      type: r.type as 'start' | 'end' | 'day_off',
      shift: r.shift,
      hours_rendered: r.hours_rendered,
      photo_url: r.photo_url,
      latitude: r.latitude,
      longitude: r.longitude,
      submitted_at: r.submitted_at,
      updated_at: r.updated_at,
      detachment_id: r.detachment_id,
      owner_id: r.guard_id,
      submitted_by: r.submitted_by,
    })
  }
  let openSoundoffCount = 0
  for (const rows of byGuard.values()) {
    if (findOpenSession(rows) !== null) openSoundoffCount++
  }

  const preflight = computePreflight({
    periodClosed: periodStatus === 'closed',
    openSoundoffCount,
    manualEditCount: manualEditCount ?? 0,
    unresolvedViolationCount: violationCount ?? 0,
    beyondTwelveCount: beyondTwelveCount ?? 0,
    hasSignatory: !!(det.dmc_signatory_name || client.dmc_portal_signatory_name),
    hasPortalEmail: !!client.dmc_portal_email,
  })

  const tokenStatus: DmcTokenStatus = rawToken
    ? {
        last_seen_at: (rawToken as any).last_seen_at as string | null,
        expires_at: (rawToken as any).expires_at as string,
        revoked_at: (rawToken as any).revoked_at as string | null,
      }
    : null

  return (
    <main className={cn(DOCUMENT_PAGE, 'py-6')}>
      <BreadcrumbName value={detachmentId} label={det.name} />
      <div className="mb-4">
        <a
          href="/dashboard/admin/manhour/dmc"
          className={cn('text-sm text-zinc-500 hover:text-zinc-800 inline-flex items-center', TAP_MD)}
        >
          ← DMC Dashboard
        </a>
      </div>
      <SingleDmcClient
        detachment={{ id: det.id, name: det.name, client_id: det.client_id, dmc_signatory_name: det.dmc_signatory_name }}
        client={{
          id: client.id,
          name: client.name,
          signature_mode: client.signature_mode,
          dmc_portal_email: client.dmc_portal_email,
          dmc_portal_signatory_name: client.dmc_portal_signatory_name,
        }}
        period={{ code: periodCode, start, end, status: periodStatus }}
        variants={variants}
        preflight={preflight}
        canWrite={canWrite}
        tokenStatus={tokenStatus}
        nowMs={getRequestNow()}
      />
      <DmcScanHistory rows={scanHistory} failed={scansErr || !!docsErr || !!voidedErr} />
    </main>
  )
}
