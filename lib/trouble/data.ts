// lib/trouble/data.ts
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import type { TroubleEvent, TroubleAccess } from './types'
import { phtDateOf } from '@/lib/datetime/pht'

export async function getTroubleAccess(): Promise<TroubleAccess> {
  const access = await getAdminAccess()
  return {
    deployment: canViewSection(access, 'deployment'),
    manhour: canViewSection(access, 'manhour'),
    discipline: canViewSection(access, 'discipline'),
  }
}

// 'YYYY-MM-DD' of a real `date` column. Those already hold a PHT calendar day
// with no time-of-day, so the leading-10 slice is exact.
function day(v: string | null): string | null { return v ? v.slice(0, 10) : null }

// 'YYYY-MM-DD' of a `timestamptz` column, in PHT. Do NOT slice these: a stored
// instant is serialized in UTC, so an evening PHT event slices to the PREVIOUS
// calendar day. (Before the incident_date timezone fix the slice happened to
// look right for `sa_critical_incidents` because the stored digits were the
// as-typed PHT wall-clock mislabelled as UTC — that coincidence is gone.)
function tsDay(v: string | null): string | null { return v ? phtDateOf(v) : null }

export async function loadTroubleEvents(access: TroubleAccess): Promise<TroubleEvent[]> {
  const supabase = await createClient()
  const out: TroubleEvent[] = []

  // Run only the permitted category reads, in parallel.
  const jobs: Array<Promise<void>> = []

  if (access.deployment) {
    // Critical incidents — own coords + is_resolved.
    jobs.push((async () => {
      const { data, error } = await (supabase as any)
        .from('sa_critical_incidents')
        .select('id, incident_date, detachment_id, latitude, longitude, is_resolved')
      if (error) { console.error('[trouble] critical fetch failed', error); return }
      for (const r of data ?? []) {
        const d = tsDay(r.incident_date); if (!d) continue
        out.push({ id: `ci:${r.id}`, category: 'critical', detachmentId: r.detachment_id ?? null, lat: r.latitude ?? null, lng: r.longitude ?? null, date: d, resolved: r.is_resolved ?? null })
      }
    })())
    // AWOL Unverified — movement events.
    jobs.push((async () => {
      const { data, error } = await (supabase as any)
        .from('guard_movement_reports')
        .select('id, effective_date, detachment_id')
        .eq('movement_type', 'awol_unverified').neq('review_status', 'cancelled')
      if (error) { console.error('[trouble] awol_unverified fetch failed', error); return }
      for (const r of data ?? []) {
        const d = day(r.effective_date); if (!d) continue
        out.push({ id: `au:${r.id}`, category: 'awol_unverified', detachmentId: r.detachment_id ?? null, lat: null, lng: null, date: d })
      }
    })())
    // AWOL (confirmed cases).
    jobs.push((async () => {
      const { data, error } = await (supabase as any)
        .from('awol_cases').select('id, last_duty_date, detachment_id')
      if (error) { console.error('[trouble] awol_cases fetch failed', error); return }
      for (const r of data ?? []) {
        const d = day(r.last_duty_date); if (!d) continue
        out.push({ id: `aw:${r.id}`, category: 'awol', detachmentId: r.detachment_id ?? null, lat: null, lng: null, date: d })
      }
    })())
    // AWOL Notice Sent — detachment via case_id → awol_cases.
    jobs.push((async () => {
      const { data, error } = await (supabase as any)
        .from('awol_notices').select('id, date_sent, awol_cases!case_id(detachment_id)')
      if (error) { console.error('[trouble] awol_notices fetch failed', error); return }
      for (const r of data ?? []) {
        const d = day(r.date_sent); if (!d) continue
        const det = Array.isArray(r.awol_cases) ? r.awol_cases[0]?.detachment_id : r.awol_cases?.detachment_id
        out.push({ id: `an:${r.id}`, category: 'awol_notice_sent', detachmentId: det ?? null, lat: null, lng: null, date: d })
      }
    })())
  }

  if (access.manhour) {
    jobs.push((async () => {
      const { data, error } = await (supabase as any)
        .from('biometric_violations').select('id, work_date, detachment_id')
      if (error) { console.error('[trouble] biometric fetch failed', error); return }
      for (const r of data ?? []) {
        const d = day(r.work_date); if (!d) continue
        out.push({ id: `bv:${r.id}`, category: 'biometric', detachmentId: r.detachment_id ?? null, lat: null, lng: null, date: d })
      }
    })())
  }

  if (access.discipline) {
    // IAS (deviation cases) + flagged deviations + RBTD discipline movements.
    jobs.push((async () => {
      const { data, error } = await (supabase as any)
        .from('ias_records').select('id, filed_at, detachment_id')
        .is('parent_movement_id', null).is('voided_at', null)
      if (error) { console.error('[trouble] ias fetch failed', error); return }
      for (const r of data ?? []) {
        const d = tsDay(r.filed_at); if (!d) continue
        out.push({ id: `ias:${r.id}`, category: 'discipline', detachmentId: r.detachment_id ?? null, lat: null, lng: null, date: d })
      }
    })())
    jobs.push((async () => {
      const { data, error } = await (supabase as any)
        .from('deviation_actions').select('id, submitted_at, detachment_id')
        .eq('action_type', 'for_discipline')
      if (error) { console.error('[trouble] deviation fetch failed', error); return }
      for (const r of data ?? []) {
        const d = tsDay(r.submitted_at); if (!d) continue
        out.push({ id: `dev:${r.id}`, category: 'discipline', detachmentId: r.detachment_id ?? null, lat: null, lng: null, date: d })
      }
    })())
    jobs.push((async () => {
      const { data, error } = await (supabase as any)
        .from('guard_movement_reports').select('id, effective_date, detachment_id')
        .eq('movement_type', 'request_back_to_duty').eq('rbtd_is_discipline_case', true).neq('review_status', 'cancelled')
      if (error) { console.error('[trouble] rbtd fetch failed', error); return }
      for (const r of data ?? []) {
        const d = day(r.effective_date); if (!d) continue
        out.push({ id: `rbtd:${r.id}`, category: 'discipline', detachmentId: r.detachment_id ?? null, lat: null, lng: null, date: d })
      }
    })())
  }

  await Promise.all(jobs)
  return out
}
