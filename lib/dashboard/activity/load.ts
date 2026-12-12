import { createClient } from '@/lib/supabase/server'
import type { ActivityEvent } from './types'
import { mergeActivity } from './merge'
import * as N from './normalizers'
import * as Q from './queries'

export type ActivityStreamResult = { events: ActivityEvent[]; asOfMs: number }

async function resolveNames(supabase: any, employeeIds: string[], userIds: string[]): Promise<Map<string,string>> {
  const names = new Map<string,string>()
  const chunk = <T,>(a: T[], n: number) => { const out: T[][] = []; for (let i=0;i<a.length;i+=n) out.push(a.slice(i,i+n)); return out }
  const empIds = [...new Set(employeeIds.filter(Boolean))]
  for (const c of chunk(empIds, 50)) {
    const { data } = await supabase.from('employees').select('id, full_name').in('id', c)
    for (const r of data ?? []) names.set(r.id, r.full_name ?? '')
  }
  const usrIds = [...new Set(userIds.filter(Boolean))]
  for (const c of chunk(usrIds, 50)) {
    const { data } = await supabase.from('profiles').select('id, full_name').in('id', c)
    for (const r of data ?? []) if (!names.has(r.id)) names.set(r.id, r.full_name ?? '')
  }
  return names
}

export async function getActivityStream(opts?: { limit?: number; beforeCursor?: string }): Promise<ActivityStreamResult> {
  const supabase = await createClient()
  const limit = opts?.limit ?? 25
  const per = 25
  // 1. run all source queries in parallel
  const [mvAudit, rqAudit, bioViol, ias, darEsc, departures, hires, uirs, inspections, darSub, coverage, webConv, webHire, augmentation] = await Promise.all([
    Q.qMovementAudit(supabase, per), Q.qRequestAudit(supabase, per), Q.qBiometricViolations(supabase, per),
    Q.qIasFiled(supabase, per), Q.qDarEscalations(supabase, per), Q.qDepartures(supabase, per),
    Q.qHires(supabase, per), Q.qUirs(supabase, per), Q.qInspections(supabase, per),
    Q.qDarSubmitted(supabase, per), Q.qCoverageGrants(supabase, per),
    Q.qWebsiteConversions(supabase, per), Q.qWebsiteHires(supabase, per),
    Q.qAugmentation(supabase, per),
  ])
  // 2. reqMeta for request audit
  const reqMeta = await Q.fetchRequestMeta(supabase, rqAudit.map((r: any) => r.request_id))
  // 3. gather ids
  const employeeIds: string[] = []
  const userIds: string[] = []
  const detIds: string[] = []
  for (const r of mvAudit) { employeeIds.push(r.new_row?.guard_id); userIds.push(r.changed_by); detIds.push(r.new_row?.detachment_id) }
  for (const m of Object.values(reqMeta) as any[]) { employeeIds.push(m.subject_guard_id); detIds.push(m.detachment_id) }
  for (const r of rqAudit) userIds.push(r.actor_id)
  for (const r of bioViol) { employeeIds.push(r.guard_id); detIds.push(r.detachment_id) }
  for (const r of ias) { employeeIds.push(r.guard_id); userIds.push(r.filed_by); detIds.push(r.detachment_id) }
  for (const r of darEsc) detIds.push(r.detachment_id)
  for (const r of departures) { employeeIds.push(r.employee_id); detIds.push(r.detachment_id) }
  for (const r of hires) { employeeIds.push(r.employee_id); detIds.push(r.detachment_id) }
  for (const r of uirs) { userIds.push(r.submitted_by); detIds.push(r.detachment_id) }
  for (const r of inspections) { userIds.push(r.submitted_by); detIds.push(r.detachment_id) }
  for (const r of darSub) detIds.push(r.detachment_id)
  for (const r of coverage) { userIds.push(r.granted_by_user_id); employeeIds.push(r.covering_employee_id); detIds.push(r.detachment_id) }
  for (const r of webConv) { detIds.push(r.meta?.converted?.detachment_id); userIds.push(r.meta?.converted?.by) }
  for (const r of webHire) { employeeIds.push(r.meta?.hired_employee_id); userIds.push(r.meta?.hired_by) }
  for (const r of augmentation) { userIds.push(r.submitted_by); userIds.push(r.reviewer_id); userIds.push(r.completed_by); employeeIds.push(r.augmenting_guard_id); detIds.push(r.detachment_id) }
  // 4. resolve names + detachment names
  const names = await resolveNames(supabase, employeeIds, userIds)
  const dets = new Map<string,string>()
  const chunk = <T,>(a: T[], n: number) => { const out: T[][] = []; for (let i=0;i<a.length;i+=n) out.push(a.slice(i,i+n)); return out }
  for (const c of chunk([...new Set(detIds.filter(Boolean))], 50)) {
    const { data } = await supabase.from('detachments').select('id, name').in('id', c)
    for (const r of data ?? []) dets.set(r.id, r.name ?? '')
  }
  // 5. normalize (filter nulls for movement/request)
  const sources: ActivityEvent[][] = [
    mvAudit.map((r: any) => N.normalizeMovementAudit(r, names, dets)).filter(Boolean) as ActivityEvent[],
    rqAudit.map((r: any) => N.normalizeRequestAudit(r, reqMeta, names, dets)).filter(Boolean) as ActivityEvent[],
    bioViol.map((r: any) => N.normalizeBiometricViolation(r, names, dets)),
    ias.map((r: any) => N.normalizeIasFiled(r, names, dets)),
    darEsc.map((r: any) => N.normalizeDarEscalation(r, names, dets)),
    departures.map((r: any) => N.normalizeDeparture(r, names, dets)),
    hires.map((r: any) => N.normalizeHire(r, names, dets)),
    uirs.map((r: any) => N.normalizeUir(r, names, dets)),
    inspections.map((r: any) => N.normalizeInspection(r, names, dets)),
    darSub.map((r: any) => N.normalizeDarSubmitted(r, names, dets)),
    coverage.map((r: any) => N.normalizeCoverageGrant(r, names, dets)),
    webConv.map((r: any) => N.normalizeWebsiteConversion(r, names, dets)).filter(Boolean) as ActivityEvent[],
    webHire.map((r: any) => N.normalizeWebsiteHire(r, names, dets)).filter(Boolean) as ActivityEvent[],
    augmentation.flatMap((r: any) => N.normalizeAugmentation(r, names, dets)).filter(Boolean) as ActivityEvent[],
  ]
  // 6. merge
  return { events: mergeActivity(sources, limit, opts?.beforeCursor), asOfMs: Date.now() }
}
