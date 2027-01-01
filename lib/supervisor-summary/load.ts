// Live state for the morning summary, read with the service-role client. Every read throws on failure: a partial read must never
// look like "nothing to do" (the run stops before it replaces anything). Rules are the existing sweeps' and pages' own.
import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { addDaysPHT, phtDateOf, phtLocalToIso } from '@/lib/datetime/pht'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { getDoc201Records, getDoc201TypeMap } from '@/lib/doc201/read'
import { buildGuardDocRows, lescRecords, type Doc201Guard } from '@/lib/doc201/portal-rows'
import { pendingKey } from '@/lib/doc201/renewal'
import { DOC201_LESC_KEY, type Doc201GridKey } from '@/lib/doc201/expiry'
import { classifyStuckEnrollments, loadStuckRows } from '@/lib/training/stuck-sweep'
import { classifyDueRefreshers, loadRecertRows } from '@/lib/training/recert-sweep'
import { getTrainingDashboardSettingsStrict } from '@/lib/training/settings'
import { loadFatiguePopulation } from '@/lib/fatigue/fatigue-sweep'
import { FATIGUE_WATCH_DAYS } from '@/lib/fatigue/fatigue-rules'
import { selectNudgeTargets, type NudgeCandidateProfile } from '@/lib/accessibility/nudge'
import { fetchEmployeesByUserIds } from '@/lib/accessibility/resolve'
import { loadEnabledInspectionDetachments } from '@/lib/post-inspections/automation'
import { collectSupervisorUserIds } from '@/lib/notifications/collect-supervisor-ids'
import { getNotificationMetaStrict } from '@/lib/notifications/registry'
import { planAudience } from '@/lib/notifications/audience'
import { dispatchGate, killSwitchActive } from '@/lib/notifications/dispatch'
import { resolveAudience } from '@/lib/notifications/resolve-audience'
import type { NotificationMetaRow } from '@/lib/notifications/registry-types'
import { readOptedOutUserIds } from '@/lib/notifications/kind-opt-out'
import type { Recipient, SectionKey, SiteCounts } from './build'
import { loadDarSites } from './dar-sites'

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The notices each section replaces: it is muted only for a login that NONE of them would reach. */
export const SECTION_KINDS: Record<SectionKey, string[]> = {
  missed_dar: ['dar.deadline_missed'],
  // Also carries the expired lines of the daily expiry digest.
  files_expired: ['doc201.expired_backlog_digest', 'document.expiry_digest'],
  // The digest is the row the fold holds back; the missed-round nudge itself keeps going out.
  missed_rounds: ['post_inspections.shift_digest'],
  accessibility: ['accessibility.overdue_digest'],
  refreshers: ['training.refresher_due'],
  training_stuck: ['training.guard_stuck'],
  files_expiring: ['document.expiry_digest'],
  fatigue: ['guard.fatigue_digest'],
  dar_today: ['dar.deadline_missed'],
}

type SupervisorSites = { sites: Set<string>; own: Set<string>; covered: NonNullable<Recipient['covered']> }

/** detachmentSupervisorUserIds' rule (own + covering today, linked logins, permanent-out skipped), for every site in two reads.
 *  Coverage is read over the missed-DAR window: an ended window adds no site, only the dates it answers for. */
async function loadSupervisorSites(admin: any, today: string): Promise<Map<string, SupervisorSites>> {
  const [sups, covs] = await Promise.all([
    fetchAllRows<any>(() => admin.from('detachment_supervisors')
      .select('detachment_id, employee_id, employees!employee_id(user_id, linked_user_ids, status)'), 1000, { tiebreak: ['detachment_id', 'employee_id'] }),
    fetchAllRows<any>(() => admin.from('dar_supervisor_coverage')
      .select('id, detachment_id, covering_from, covering_until, employees!covering_employee_id(user_id, linked_user_ids, status)')
      .is('revoked_at', null).lte('covering_from', today).gte('covering_until', addDaysPHT(today, -7))),
  ])
  const out = new Map<string, SupervisorSites>()
  const add = (rows: any[], own: boolean) => {
    for (const r of rows) {
      for (const userId of collectSupervisorUserIds([r], [])) {
        let entry = out.get(userId)
        if (!entry) out.set(userId, (entry = { sites: new Set(), own: new Set(), covered: [] }))
        if (!own) entry.covered.push({ site: r.detachment_id, from: r.covering_from, until: r.covering_until })
        if (own || r.covering_until >= today) entry.sites.add(r.detachment_id)
        if (own) entry.own.add(r.detachment_id)
      }
    }
  }
  add(sups, true)
  add(covs, false)
  return out
}

type Bag = Map<string, Set<string>>
const put = (bag: Bag, site: string | null | undefined, item: string) => {
  if (!site) return
  let set = bag.get(site)
  if (!set) bag.set(site, (set = new Set()))
  set.add(item)
}
/** `names` (by the bag's own ids) lists who is behind each count. */
const tally = (bag: Bag, names?: Map<string, string | null>) => new Map([...bag].map(([site, set]) =>
  [site, { count: set.size, ...(names ? { people: [...set].map((id) => names.get(id) || 'Guard') } : {}) }]))

/** The expiring-files page's own population and rows: everyone active at the site, pending renewals and HR-only papers left out. */
async function loadFiles(admin: any, siteIds: string[], today: string): Promise<Pick<SiteCounts, 'files_expired' | 'files_expiring'>> {
  const employees = await selectInChunksStrict<any>(siteIds, (chunk) => fetchAllRows<any>(() => admin.from('employees')
    .select('id, detachment_id, license_expiry_date').in('detachment_id', chunk)
    .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)).then((data) => ({ data, error: null })))
  const ids = employees.map((e: any) => e.id as string)
  const typeMap = await getDoc201TypeMap(admin)
  const hidden = await admin.from('document_types').select('id').eq('hr_only', true)
  if (hidden.error && hidden.error.code !== '42703') throw new Error('document types read failed')
  for (const t of (hidden.data ?? []) as { id: string }[]) typeMap.delete(t.id)
  const records = await getDoc201Records(admin, ids, typeMap, { strict: true })
  const pending = await selectAllInChunks<any>(ids, (chunk) => admin.from('doc201_renewal_submissions')
    .select('employee_id, document_types!document_type_id(key)').eq('status', 'pending').in('employee_id', chunk))
  const pendingSet = new Set(pending.map((p: any) => pendingKey(p.employee_id,
    (p.document_types?.key === 'security_license' ? DOC201_LESC_KEY : p.document_types?.key) as Doc201GridKey)))
  const guards: Doc201Guard[] = employees.map((e: any) => ({
    id: e.id, fullName: '', guardCode: null, position: null, employeeType: null, detachmentId: e.detachment_id, detachmentName: null,
  }))
  const { expired, expiring } = buildGuardDocRows(guards,
    [...records, ...lescRecords(employees.map((e: any) => ({ id: e.id, licenseExpiryDate: e.license_expiry_date ?? null })))],
    today, pendingSet)
  const bySite = (rows: typeof expired) => {
    const bag: Bag = new Map()
    for (const r of rows) put(bag, r.guard.detachmentId, r.guard.id)
    return tally(bag)
  }
  return { files_expired: bySite(expired), files_expiring: bySite(expiring) }
}

async function loadTraining(admin: any, now: Date): Promise<Pick<SiteCounts, 'training_stuck' | 'refreshers'>> {
  const settings = await getTrainingDashboardSettingsStrict(admin)
  const stuck: Bag = new Map()
  // Already-notified markers are ignored: this is the state today, not what is new.
  const stuckRows = (await loadStuckRows(admin)).map((r) => ({ ...r, stuck_notified_days: [] }))
  for (const h of classifyStuckEnrollments(stuckRows, settings, now)) put(stuck, h.detachmentId, h.employeeId)
  const due: Bag = new Map()
  const recertRows = (await loadRecertRows(admin)).map((r) => ({ ...r, notifiedTiers: [] }))
  for (const h of classifyDueRefreshers(recertRows, now.getTime(), settings.refresherDueSoonDays)) put(due, h.detachmentId, h.completionId)
  return { training_stuck: tally(stuck), refreshers: tally(due) }
}

/** The weekly accessibility nudge's population: active non-admin logins past the cycle, one person per employee. */
async function loadAccessibility(admin: any, now: Date): Promise<SiteCounts['accessibility']> {
  // pii-read: service-role — the summary run passes the service-role client
  const profiles = await fetchAllRows<NudgeCandidateProfile>(() => admin.from('profiles')
    .select('id, email, full_name, roles, last_accessibility_at').eq('status', 'active'))
  const targets = selectNudgeTargets(profiles, now.getTime(), true)
  const employees = await fetchEmployeesByUserIds(admin, targets.map((t) => t.id))
  const bag: Bag = new Map()
  const names = new Map<string, string | null>()
  for (const t of targets) {
    const emp = employees.get(t.id)
    if (!emp) continue
    put(bag, emp.detachment_id, emp.id)
    names.set(emp.id, emp.full_name)
  }
  return tally(bag, names)
}

/** Open findings flagged since the last successful run's morning, by creation time: a night round flagged after 06:30 carries the
 *  earlier shift date, so a date filter would leave it out of every summary. The window reaches back over failed mornings (7 days
 *  at most), so their rounds are in the next summary. */
async function loadMissedRounds(admin: any, today: string, lastSuccess: string | null): Promise<SiteCounts['missed_rounds']> {
  const yesterday = addDaysPHT(today, -1)
  const weekAgo = addDaysPHT(today, -7)
  // The PHT date 6½ hours before that run is the day of the last 06:30 it covered.
  const ran = Date.parse(lastSuccess ?? '')
  const covered = Number.isNaN(ran) ? yesterday : phtDateOf(new Date(ran - 6.5 * 3_600_000).toISOString())
  const since = covered > yesterday ? yesterday : covered < weekAgo ? weekAgo : covered
  const from = phtLocalToIso(`${since}T06:30`)!
  const until = phtLocalToIso(`${today}T06:30`)!
  const enabled = await loadEnabledInspectionDetachments(admin)
  const findings = await selectAllInChunks<any>(enabled.map((d) => d.id), (chunk) => admin.from('inspection_findings')
    .select('id, detachment_id').eq('kind', 'missed_round').eq('status', 'open')
    .gte('created_at', from).lt('created_at', until).in('detachment_id', chunk))
  const bag: Bag = new Map()
  for (const f of findings) put(bag, f.detachment_id, f.id)
  return tally(bag)
}

/** Escalated dates of the last 7 PHT days that still have no submitted/amended DAR, at sites that have started filing. */
export async function loadDar(admin: any, today: string): Promise<Pick<SiteCounts, 'missed_dar' | 'dar_today'>> {
  const sites = (await loadDarSites(admin)).filter((s) => s.started)
  const started = sites.map((s) => s.id)
  const since = new Map(sites.map((s) => [s.id, s.firstFiled!]))
  const from = addDaysPHT(today, -7)
  const read = (table: string, columns: string, tiebreak: string[]) => selectAllInChunks<any>(started, (chunk) =>
    admin.from(table).select(columns).in('detachment_id', chunk).gte('work_date', from).lte('work_date', today), { tiebreak })
  const [escalations, entries] = await Promise.all([
    read('dar_escalations', 'detachment_id, work_date', ['detachment_id', 'work_date']),
    read('dar_entries', 'detachment_id, work_date, draft_or_submitted, escalation_fired_at', ['id']),
  ])
  const filed = new Set(entries.filter((e: any) => e.draft_or_submitted !== 'draft').map((e: any) => `${e.detachment_id}|${e.work_date}`))
  const bag: Bag = new Map()
  for (const r of [...escalations, ...entries.filter((e: any) => e.escalation_fired_at)]) {
    // Nothing before the first filing is missed (the sweeper's own bound).
    if (r.work_date >= since.get(r.detachment_id)! && !filed.has(`${r.detachment_id}|${r.work_date}`)) put(bag, r.detachment_id, r.work_date)
  }
  return {
    missed_dar: new Map([...bag].map(([site, dates]) => [site, { count: dates.size, dates: [...dates].sort() }])),
    dar_today: new Map(started.filter((s) => !filed.has(`${s}|${today}`)).map((s) => [s, { count: 1 }])),
  }
}

export type SummaryState = { recipients: Recipient[]; counts: SiteCounts; siteNames: Map<string, string> }

/** Whom a replaced kind reaches, read as resolveDispatch reads it: 'nobody' = the kind is off; null = no restriction (legacy
 *  routing, supervisors in the audience, or nobody resolved: the empty-audience floor); else its configured audience. Throws
 *  when the lookup fails. */
async function configuredAudience(meta: NotificationMetaRow): Promise<'nobody' | Set<string> | null> {
  const plan = planAudience(meta.audience)
  const gate = dispatchGate({ killSwitchActive: killSwitchActive('supervisor'), enabled: meta.enabled, retain: plan.retain, routeViaRegistry: meta.route_via_registry })
  if (gate === 'skip') return 'nobody'
  if (gate === 'legacy' || plan.contextual.includes('detachment_supervisor')) return null
  const ids = await resolveAudience(plan, {}, true)
  return ids.length > 0 ? new Set(ids) : null
}

/** The logins a replaced notice would reach: the kind on, inside its configured audience, not switched off by the person. */
async function reachedBy(admin: any, kind: string, userIds: string[], dar: boolean): Promise<string[]> {
  const meta = await getNotificationMetaStrict('supervisor', kind)
  const allowed = dar ? (meta.enabled ? null : 'nobody') : await configuredAudience(meta)
  if (allowed === 'nobody') return []
  const ids = allowed ? userIds.filter((id) => allowed.has(id)) : userIds
  if (meta.mandatory) return ids
  const off = await readOptedOutUserIds(admin, ids, kind)
  // Unknown read = include it (an extra line is harmless).
  return off.known ? ids.filter((id) => !off.ids.has(id)) : ids
}

export async function loadSummaryState(admin: any, today: string, now: Date, lastSuccess: string | null): Promise<SummaryState> {
  const bySupervisor = await loadSupervisorSites(admin, today)
  // linked_user_ids has no foreign key: one deleted login would fail the whole insert (resolveAudience's own active-profile check).
  const profiles = await selectInChunksStrict<any>([...bySupervisor.keys()], (chunk) => admin.from('profiles').select('id').eq('status', 'active').in('id', chunk))
  const active = new Set(profiles.map((p: any) => p.id as string))
  for (const userId of [...bySupervisor.keys()]) if (!active.has(userId)) bySupervisor.delete(userId)
  const siteIds = [...new Set([...bySupervisor.values()].flatMap((s) => [...s.sites, ...s.covered.map((c) => c.site)]))]
  const names = await selectInChunksStrict<any>(siteIds, (chunk) => admin.from('detachments').select('id, name').in('id', chunk))
  const [files, training, fatigueRows, accessibility, missedRounds, dar] = await Promise.all([
    loadFiles(admin, siteIds, today),
    loadTraining(admin, now),
    loadFatiguePopulation(admin, today, FATIGUE_WATCH_DAYS),
    loadAccessibility(admin, now),
    loadMissedRounds(admin, today, lastSuccess),
    loadDar(admin, today),
  ])
  const fatigue: Bag = new Map()
  for (const r of fatigueRows) put(fatigue, r.detachmentId, r.guardId)
  const guardNames = new Map(fatigueRows.map((r) => [r.guardId, r.guardName]))

  const userIds = [...bySupervisor.keys()]
  const muted = new Map<string, Set<SectionKey>>(userIds.map((id) => [id, new Set()]))
  const reachedByKind = new Map<string, string[]>()
  for (const [key, kinds] of Object.entries(SECTION_KINDS) as [SectionKey, string[]][]) {
    // The two DAR sections replace the SQL sweeper's notice, which never used the configured routing.
    const dar = key === 'missed_dar' || key === 'dar_today'
    for (const kind of kinds) {
      if (!reachedByKind.has(kind)) reachedByKind.set(kind, await reachedBy(admin, kind, userIds, dar))
    }
    const reached = new Set(kinds.flatMap((kind) => reachedByKind.get(kind)!))
    for (const [id, set] of muted) if (!reached.has(id)) set.add(key)
  }
  return {
    recipients: [...bySupervisor].map(([userId, s]) => ({ userId, sites: [...s.sites], ownSites: [...s.own], covered: s.covered, muted: muted.get(userId)! })),
    counts: { ...files, ...training, ...dar, fatigue: tally(fatigue, guardNames), accessibility, missed_rounds: missedRounds },
    siteNames: new Map(names.map((d: any) => [d.id as string, d.name as string])),
  }
}
