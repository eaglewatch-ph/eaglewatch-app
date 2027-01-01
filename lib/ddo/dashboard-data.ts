import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getDdoDueDay } from '@/lib/ddo/settings'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import {
  buildDdoDashboardRows,
  type DdoDashboardRow,
  type DdoDetInput,
  type DdoRecInput,
} from '@/lib/ddo/dashboard'
import { openRegenDetSet } from '@/lib/ddo/regen'
import { resolveDdoEmailPause } from '@/lib/ddo/email'
import { resolveDdoEmailCadence } from '@/lib/ddo/cadence'

export type DdoDashboardData = {
  today: string
  dueDay: number
  rows: DdoDashboardRow[]
  clients: string[]
  areas: string[]
}

type DetQueryRow = {
  id: string; name: string | null; area: string | null; email: string | null
  ddo_email_paused: boolean | null
  ddo_auto_email_enabled: boolean | null
  ddo_email_day: number | null
  clients: {
    name: string | null
    ddo_email_paused: boolean | null
    ddo_auto_email_enabled: boolean | null
    ddo_email_day: number | null
  } | null
}

/**
 * Dashboard read: active detachments + ALL non-voided DDO records, joined in JS
 * by the pure builder. Uses `fetchAllRows` to page past PostgREST's 1000-row cap
 * (the non-voided DDO set grows unbounded over months), so the "Last DDO" column
 * stays correct for sites whose latest filing is old.
 */
export async function loadDdoDashboard(supabase: SupabaseClient): Promise<DdoDashboardData> {
  const today = getRequestTodayPHT()
  const dueDay = await getDdoDueDay(supabase)

  const [detRows, recRows, regenRows] = await Promise.all([
    fetchAllRows<DetQueryRow>(() =>
      // The site address is read by the server; every caller is a gated Materials screen or the cron.
      (createAdminClient() as any)
        .from('detachments')
        .select('id, name, area, email, client_id, ddo_email_paused, ddo_auto_email_enabled, ddo_email_day, clients(name, ddo_email_paused, ddo_auto_email_enabled, ddo_email_day)')
        .in('status', [...DETACHMENT_ACTIVE_STATUSES])
        .order('id', { ascending: true }),
    ),
    fetchAllRows<DdoRecInput>(() =>
      (supabase as any)
        .from('detachment_ddos')
        .select('id, detachment_id, ddo_no, period_start, period_end, period_label, issued_date, voided_at, last_emailed_at, last_emailed_to, last_email_status')
        .is('voided_at', null)
        .order('id', { ascending: true }),
    ),
    fetchAllRows<{ detachment_id: string }>(() =>
      (supabase as any)
        .from('ddo_regen_requests')
        .select('detachment_id')
        .eq('status', 'open')
        .order('detachment_id', { ascending: true }),
    ),
  ])

  const dets: DdoDetInput[] = detRows.map((d) => ({
    id: d.id,
    name: d.name ?? '',
    client: d.clients?.name ?? '',
    area: d.area ?? null,
    email: d.email ?? null,
    emailPaused: resolveDdoEmailPause({
      globalPaused: false,
      clientPaused: d.clients?.ddo_email_paused ?? null,
      detachmentPaused: d.ddo_email_paused ?? null,
    }).paused,
    detachmentPaused: d.ddo_email_paused ?? null,
    ...(() => {
      const cad = resolveDdoEmailCadence({
        clientEnabled: d.clients?.ddo_auto_email_enabled ?? false,
        clientDay: d.clients?.ddo_email_day ?? null,
        detEnabled: d.ddo_auto_email_enabled ?? null,
        detDay: d.ddo_email_day ?? null,
      })
      return { autoEmailEnabled: cad.enabled, emailDay: cad.day }
    })(),
  }))
  const recs: DdoRecInput[] = recRows

  const regenByDet = openRegenDetSet(regenRows)
  const rows = buildDdoDashboardRows(dets, recs, today, dueDay, regenByDet)
  const clients = [...new Set(dets.map((d) => d.client).filter(Boolean))].sort()
  const areas = [...new Set(dets.map((d) => d.area).filter((a): a is string => !!a))].sort()

  return { today, dueDay, rows, clients, areas }
}
