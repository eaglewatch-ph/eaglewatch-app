// lib/employees/document-reminder-sweep.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { DOC201_DOC_KEYS, DOC201_EXPIRING_WINDOW_DAYS } from '@/lib/doc201/expiry'
import { crossedReminderTiers, RESIGNATION_LETTER_DOC_KEY } from '@/lib/employees/documents-pure'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { isKindDisabled, resolveDispatch } from '@/lib/notifications/dispatch'
import { createDigestRunCadence } from '@/lib/notifications/digest-cadence'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { buildAdminDigest, buildSupervisorDigests, type DigestLine } from './document-digest'

export type SweepRecord = {
  id: string
  employee_id: string
  detachment_id: string | null
  expiry_date: string | null
  reminded_thresholds: number[]
  reminder_days: number[]
}
type RecordMeta = { label?: string; name?: string; userId?: string | null; linkedUserIds?: string[]; hrOnly?: boolean; outside201?: boolean }
export type SweepRecordWithMeta = SweepRecord & { meta: RecordMeta }

export type ReminderAlert = {
  recordId: string
  employeeId: string
  detachmentId: string | null
  tier: number        // a reminder_days value, or -1 for expired
  expired: boolean
}

/** Pure: which alerts should fire this run (deduped vs reminded_thresholds). */
export function classifyReminders(records: SweepRecord[], today: string): ReminderAlert[] {
  const out: ReminderAlert[] = []
  for (const r of records) {
    const tiers = crossedReminderTiers(r.expiry_date, today, r.reminder_days, r.reminded_thresholds)
    for (const tier of tiers) {
      out.push({ recordId: r.id, employeeId: r.employee_id, detachmentId: r.detachment_id, tier, expired: tier === -1 })
    }
  }
  return out
}

/** I/O seam so the ordering contract is unit-testable without a DB. */
export type SweepDeps = {
  today: string
  loadRecords: () => Promise<SweepRecordWithMeta[]>
  detachmentNames: (ids: string[]) => Promise<Map<string, string>>
  notifyAdminsDigest: (d: { title: string; body: string; count: number }) => Promise<void>
  /** `inSummary` = every line of this site's digest is one the morning summary lists. */
  notifySupervisorDigest: (detachmentId: string, d: { title: string; body: string; inSummary: boolean }) => Promise<void>
  isPersonalDisabled: (kind: 'document.expiring' | 'document.expired') => Promise<boolean>
  insertPersonalCopies: (
    a: ReminderAlert, meta: RecordMeta, kind: 'document.expiring' | 'document.expired',
    priority: 'high' | 'medium', title: string, body: string,
  ) => Promise<void>
  stampThresholds: (recordId: string, mergedThresholds: number[]) => Promise<void>
}

export type SweepResult = { scanned: number; fired: number; errors: number }

/** Orchestrator: classify → digest phase (abort-on-throw, nothing stamped) →
 *  per-record personal copy (gated) + stamp (always proceeds). */
export async function runSweepWithDeps(deps: SweepDeps): Promise<SweepResult> {
  const records = await deps.loadRecords()
  const alerts = classifyReminders(records, deps.today)
  const metaById = new Map(records.map((r) => [r.id, r.meta]))
  const recordById = new Map(records.map((r) => [r.id, r]))

  // ── Digest phase (BEFORE any stamping). A throw aborts the whole run with
  //    nothing stamped → clean retry next day. A registry-disabled skip is not
  //    a failure: notifyAdmins/notifySupervisors return silently, so we proceed. ──
  const detIds = Array.from(new Set(alerts.map((a) => a.detachmentId).filter((x): x is string => !!x)))
  const detNames = detIds.length ? await deps.detachmentNames(detIds) : new Map<string, string>()
  const lines: DigestLine[] = alerts.map((a) => {
    const m = metaById.get(a.recordId)
    return {
      detachmentId: a.detachmentId,
      detachmentName: a.detachmentId ? (detNames.get(a.detachmentId) ?? 'Unknown detachment') : 'Unassigned',
      employeeName: m?.name ?? 'Unknown',
      docLabel: m?.label ?? 'Document',
      tier: a.tier, expired: a.expired,
    }
  })

  const adminDigest = buildAdminDigest(lines)
  if (adminDigest) await deps.notifyAdminsDigest({ ...adminDigest, count: lines.length })
  // HR-only document types are for HR and the guard: their lines never reach a supervisor's digest (`lines` is index-aligned with `alerts`).
  const supDigests = buildSupervisorDigests(lines.filter((_, i) => !metaById.get(alerts[i].recordId)?.hrOnly))
  // One digest per site holds every tier crossed this run. The morning summary lists only 201 papers expired or expiring within
  // its window, so a site with any other line (an earlier tier, another kind of paper) keeps its inbox rows.
  const horizon = addDaysPHT(deps.today, DOC201_EXPIRING_WINDOW_DAYS)
  const notInSummary = new Set(alerts
    .filter((a) => !metaById.get(a.recordId)?.hrOnly && (metaById.get(a.recordId)?.outside201 || recordById.get(a.recordId)!.expiry_date! > horizon))
    .map((a) => a.detachmentId))
  // Sequential so a throw aborts before any stamping (Promise.all would let
  // some digests race ahead; sequential keeps the abort boundary crisp).
  for (const [detId, d] of supDigests) await deps.notifySupervisorDigest(detId, { ...d, inSummary: !notInSummary.has(detId) })

  // ── Per-record: personal copy (gated) + stamp (always). ──
  const [expiringDisabled, expiredDisabled] = await Promise.all([
    deps.isPersonalDisabled('document.expiring'),
    deps.isPersonalDisabled('document.expired'),
  ])

  const alertsByRecord = new Map<string, ReminderAlert[]>()
  for (const a of alerts) {
    const list = alertsByRecord.get(a.recordId)
    if (list) list.push(a)
    else alertsByRecord.set(a.recordId, [a])
  }

  let fired = 0
  let errors = 0
  for (const [recordId, recordAlerts] of alertsByRecord) {
    try {
      const meta = metaById.get(recordId) ?? {}
      for (const a of recordAlerts) {
        const kind = a.expired ? 'document.expired' : 'document.expiring'
        const disabled = a.expired ? expiredDisabled : expiringDisabled
        if (!disabled) {
          const priority: 'high' | 'medium' = a.expired || a.tier <= 7 ? 'high' : 'medium'
          const title = a.expired
            ? `Document expired: ${meta.label} — ${meta.name}`
            : `Document expiring in ${a.tier} days: ${meta.label} — ${meta.name}`
          const body = a.expired
            ? `${meta.name}'s ${meta.label} has expired. Please coordinate the renewal.`
            : `${meta.name}'s ${meta.label} expires in ${a.tier} days.`
          await deps.insertPersonalCopies(a, meta, kind, priority, title, body)
        }
        fired++
      }
      // Stamp reminded_thresholds — proceeds even when the personal kind is
      // disabled (deliberate silence must not accumulate a re-enable backlog).
      const rec = recordById.get(recordId)!
      const tiersFired = recordAlerts.map((a) => a.tier)
      const merged = Array.from(new Set([...(rec.reminded_thresholds ?? []), ...tiersFired]))
      await deps.stampThresholds(recordId, merged)
    } catch (e) {
      errors++
      console.error('[expiring-documents-sweep] record failed', { recordId, error: e })
      continue
    }
  }

  return { scanned: records.length, fired, errors }
}

/**
 * The document records this sweep reminds about: active staff only, and NEVER the security licence. A dated `security_license` record
 * (the doc201_apply_renewal RPC dual-writes one) is owned by the licence notice sweep (lib/doc201/licence-notice-sweep.ts), which warns the
 * guard and their supervisor on its own cadence; reminding here too would send the same warning twice from two senders.
 */
export function toSweepRecords(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any[],
  inactive: ReadonlySet<string>,
  hrOnlyTypeIds: ReadonlySet<string> = new Set(),
): SweepRecordWithMeta[] {
  return data
    .filter((r) => !inactive.has(r.employees?.status))
    .filter((r) => r.document_types?.key !== 'security_license')
    // a resignation letter's date is the last working day, not an expiry: it has its own notices (#2607)
    .filter((r) => r.document_types?.key !== RESIGNATION_LETTER_DOC_KEY)
    .map((r) => ({
      id: r.id, employee_id: r.employee_id,
      detachment_id: r.employees?.detachment_id ?? null,
      expiry_date: r.expiry_date,
      reminded_thresholds: r.reminded_thresholds ?? [],
      reminder_days: r.document_types?.reminder_days ?? [60, 30, 7],
      meta: { label: r.document_types?.label, name: r.employees?.full_name,
              userId: r.employees?.user_id, linkedUserIds: r.employees?.linked_user_ids ?? [],
              ...(hrOnlyTypeIds.has(r.document_type_id) ? { hrOnly: true } : {}),
              ...((DOC201_DOC_KEYS as readonly string[]).includes(r.document_types?.key) ? {} : { outside201: true }) },
    }))
}

/** Real-deps wrapper used by the cron route. */
export async function runDocumentReminderSweep(): Promise<SweepResult> {
  const admin = createAdminClient()
  const today = todayPHT()
  const INACTIVE = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)

  // Digest cadence dial (owner-tunable, PR4): claimed LAZILY — each row's
  // gate is evaluated only when that digest actually has content to send
  // this run (the deps callbacks below are only invoked with a non-empty
  // digest), never eagerly at the top of the daily cron. Claiming up front
  // would burn a daily/weekly slot on empty days; worse, crossings are
  // stamped on discovery (reminded_thresholds, stampThresholds below) with
  // NO window cursor, so a burned slot doesn't delay content — the held
  // days' crossings are dropped from email forever. Memoized: the
  // supervisor kind fires once PER DETACHMENT in a loop, and claiming
  // per-detachment would let detachment 1 burn detachment N's claim for the
  // SAME kind in the SAME run (the exact per-recipient-throttle bug the
  // leads digest removed) — so each kind claims exactly once per run, on
  // its first actual send.
  // NOTE: because there is no accumulation window, sub-cron cadences can
  // never aggregate held days for this kind — the Settings UI therefore
  // only offers 'off' here (cadenceOptions in email-controls-meta.ts); the
  // gate still handles daily/weekly defensively if set via SQL.
  // Each slot is given back at the end of the run when none of ITS emails went out and no send threw (#1996).
  const adminRun = createDigestRunCadence('admin', 'document.expiry_digest')
  const supRun = createDigestRunCadence('supervisor', 'document.expiry_digest')

  return runSweepWithDeps({
    today,
    loadRecords: async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await fetchAllRows<any>(() => (admin as any)
        .from('employee_document_records')
        .select(`id, employee_id, document_type_id, expiry_date, reminded_thresholds,
                 document_types!document_type_id(reminder_days, label, key),
                 employees!employee_id(full_name, status, detachment_id, user_id, linked_user_ids)`)
        .not('expiry_date', 'is', null)
        .is('pending_renewal_id', null))
      // A separate read, so the sweep works before 20270306102000 is applied (42703: no column yet, so no HR-only type). Any other
      // failure aborts the run with nothing stamped rather than mail an HR-only line to supervisors.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // Paged: a type left off a capped page would reach the supervisors.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hrOnly = await fetchAllRows<{ id: string }>(() => (admin as any).from('document_types').select('id').eq('hr_only', true))
        .catch((error) => { if (error?.code !== '42703') throw error; return [] as Array<{ id: string }> })
      return toSweepRecords(data, INACTIVE, new Set(hrOnly.map((t) => t.id)))
    },
    detachmentNames: async (ids) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data } = await (admin as any).from('detachments').select('id, name').in('id', ids)
      const m = new Map<string, string>()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const d of (data ?? []) as any[]) m.set(d.id, d.name)
      return m
    },
    notifyAdminsDigest: async ({ title, body, count }) => {
      // lazy claim — only reached when the digest has lines
      await adminRun.send((gate) => notifyAdmins({
        allFailed: 'queue',
        type: 'document.expiry_digest', priority: 'high', title, body, payload: { count },
        restrictChannels: gate.send ? undefined : ['in_app'],
        // Stable per day (#1995): a same-day retry after a released slot reuses each recipient's key.
        idempotencyBase: `document.expiry_digest:${today}`,
      }))
    },
    notifySupervisorDigest: async (detachmentId, { title, body, inSummary }) => {
      // lazy + memoized — one claim per run across all detachments
      await supRun.send((gate) => notifySupervisors({
        allFailed: 'queue',
        inboxVia: inSummary ? 'daily-summary' : undefined, type: 'document.expiry_digest', priority: 'medium', detachmentId, title, body, payload: {},
        restrictChannels: gate.send ? undefined : ['in_app'],
        idempotencyBase: `document.expiry_digest:${today}:${detachmentId}`,
      }))
    },
    isPersonalDisabled: (kind) => isKindDisabled('personal', kind),
    insertPersonalCopies: async (a, meta, kind, priority, title, body) => {
      const allIds = [...new Set([meta.userId, ...(meta.linkedUserIds ?? [])])]
        .filter((x): x is string => typeof x === 'string')
      if (allIds.length === 0) return
      const dispatch = await resolveDispatch(
        'personal', kind,
        { subjectGuardUserIds: allIds, detachmentId: a.detachmentId ?? null },
        'documents',
      )
      // 'skip' is a dispatch-contract backstop: the isPersonalDisabled gate at
      // the call site already owns "disabled" (same cached meta read).
      if (dispatch.mode === 'skip') return
      const routed = dispatch.mode === 'registry' ? dispatch.recipientIds : allIds
      // An HR-only paper is named to the guard only, even when Settings adds the detachment's supervisors (or anyone else) to this notice.
      const recipientIds = meta.hrOnly ? routed.filter((id) => allIds.includes(id)) : routed
      if (recipientIds.length === 0) return
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (admin as any).from('supervisor_notifications').insert(
        recipientIds.map((uid) => ({
          recipient_user_id: uid, kind, priority, detachment_id: a.detachmentId, title, body,
          payload: { record_id: a.recordId, employee_id: a.employeeId, tier: a.tier, self: true },
        })),
      )
    },
    stampThresholds: async (recordId, merged) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (admin as any).from('employee_document_records')
        .update({ reminded_thresholds: merged }).eq('id', recordId)
      if (error) throw error
    },
  }).finally(() => Promise.all([adminRun.finish(), supRun.finish()]).then(() => undefined))
}
