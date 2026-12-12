// lib/dmc/overdue-reminder.ts
// Daily cron body (08:30 PHT) for the signed-DMC overdue notices (#3242, registry keys dmc.signed_overdue_sa and dmc.signed_overdue_admin_count,
// migration 20270124110000). Reads the same unsigned-DMC list as the admin tab (loadUnsignedDmc) and:
//  1. sends each Security Assistant of a store ONE in-app reminder per (login, store, period) for every period whose signed DMC is past its due
//     date, never repeated: the dedupe is the `notifications` rows of the kind since UNSIGNED_DMC_FROM, keyed by recipient + store + period dates (and a
//     unique index per kind backs it against overlapping runs). Only logins that can attach a copy to the store (dmc_owner_detachment_ids, write) are told;
//  2. sends the Manhour admins / managers who can view the DMC section (recipientsWhoCanViewDmc, the same filter as the signed-copy notice) at most
//     ONE count notice per PHT day, and only when something is overdue.
// Both are sent only when the registry routes the kind, resolved strictly (a failed read is an error, never a legacy fallback). Personal notices (never the shared admin inbox), in-app only. Insert-then-count like open-duty-nudge: a crash between two inserts
// re-sends only the not-yet-inserted targets on the next run. Every read that decides "already sent" or "who" throws on failure (the run is then
// reported failed and nothing is sent); a failure on one store-period is counted in `errors` and never starves the rest.
import 'server-only'
import { formatShortDatePHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { loadUnsignedDmc } from './unsigned-dmc'
import { UNSIGNED_DMC_FROM, type UnsignedDmcRow } from './unsigned-dmc-fold'
import { recipientsWhoCanViewDmc } from './signed-scan-notify'

export const SA_KIND = 'dmc.signed_overdue_sa'
export const ADMIN_KIND = 'dmc.signed_overdue_admin_count'

type SentRow = { recipient_id: string; payload: Record<string, unknown> | null }
type EmployeeLogins = { id: string; user_id: string | null; linked_user_ids: string[] | null }

/** One notice per (recipient, store, period): the dates are part of the key, like the signed-document identity in the fold. */
const sentKey = (recipient: string, r: Pick<UnsignedDmcRow, 'detachmentId' | 'periodCode' | 'periodStart' | 'periodEnd'>) =>
  `${recipient}:${r.detachmentId}:${r.periodCode}:${r.periodStart}:${r.periodEnd}`

export function overdueSaCopy(r: UnsignedDmcRow): { title: string; body: string } {
  return {
    title: `Signed DMC overdue · ${r.detachmentName}`,
    body: `The store manager's signed DMC for period ${r.periodCode} was due ${formatShortDatePHT(r.dueDate!, { year: true })}. Attach the signed copy on the DMC page.`,
  }
}

export function overdueAdminCopy(stores: number): { title: string; body: string } {
  return {
    title: `${stores} ${stores === 1 ? 'store is' : 'stores are'} overdue for a signed DMC`,
    body: 'Open the Unsigned DMC tab to see which stores and periods are past their due date.',
  }
}

export async function runDmcSignedOverdue(sb: any, opts: { now?: Date } = {}): Promise<Record<string, unknown>> {
  const nowIso = (opts.now ?? new Date()).toISOString()
  const today = phtDateOf(nowIso)

  // Service-role client built by withCronHealth. Every read below throws on failure, so a run that cannot tell what was already sent sends nothing.
  const { rows, saEmployeeIds } = await loadUnsignedDmc(sb, today)
  const overdue = rows.filter((r) => r.overdue && r.dueDate)
  // The SA can attach a signed copy only once the period is closed (the SA DMC list's rule), so an overdue row of a still-open period reminds nobody
  // on the SA side; the admin count below mirrors the admin Unsigned tab and keeps it.
  const saOverdue = overdue.filter((r) => r.status !== 'period_open')

  const sentRows = await fetchAllRows<SentRow>(() =>
    sb.from('notifications').select('id, recipient_id, payload').eq('kind', SA_KIND).gte('created_at', phtDayBoundsUtc(UNSIGNED_DMC_FROM).gteUtc))
  const alreadySent = new Set<string>()
  for (const s of sentRows) {
    const p = s.payload ?? {}
    alreadySent.add(sentKey(s.recipient_id, {
      detachmentId: String(p.detachment_id ?? ''), periodCode: String(p.period_code ?? ''), periodStart: String(p.period_start ?? ''), periodEnd: String(p.period_end ?? ''),
    }))
  }
  // Keyed like the dedupe index (payload as_of, not created_at: a run that started before midnight may insert just after it). Per recipient, not "any row today": a run that failed or was killed after some admins keep retrying the rest on the next same-day run.
  const adminSentToday = new Set((await fetchAllRows<{ id: string; recipient_id: string }>(() =>
    sb.from('notifications').select('id, recipient_id').eq('kind', ADMIN_KIND).eq('payload->>as_of', today))).map((n) => n.recipient_id))

  const employeeIds = [...new Set(saOverdue.flatMap((r) => saEmployeeIds[r.detachmentId] ?? []))]
  const logins = new Map<string, string[]>()
  for (const e of await selectAllInChunks<EmployeeLogins>(employeeIds, (chunk) =>
    // pii-read: service-role — cron-only; sb is the service-role client built by withCronHealth
    sb.from('employees').select('id, user_id, linked_user_ids').in('id', chunk))) {
    logins.set(e.id, [...new Set([e.user_id, ...(e.linked_user_ids ?? [])].filter((x): x is string => Boolean(x)))])
  }

  let sent = 0
  let skipped = 0
  let errors = 0
  // Insert one notice per recipient: a 23505 from the dedupe index (migration 20270124110000) means an overlapping run already sent it, which is not an error.
  async function insertOne(row: { recipient_id: string; kind: string; payload: Record<string, unknown> }): Promise<'sent' | 'duplicate' | 'failed'> {
    const { error, status } = await sb.from('notifications').insert(row)
    // status 0 = the request never reached the server and supabase-js resolved with no error: not delivered.
    if (!error && status !== 0) return 'sent'
    if (error?.code === '23505') return 'duplicate'
    errors++
    console.error('[dmc-signed-overdue] insert failed', { kind: row.kind, error: error ?? 'status 0' })
    return 'failed'
  }

  async function insertScoped(recipient: string, detachmentId: string, payload: Record<string, unknown>): Promise<'sent' | 'duplicate' | 'skipped' | 'failed'> {
    const { data, error, status } = await sb.rpc('dmc_insert_signed_overdue_notice', { p_recipient: recipient, p_detachment: detachmentId, p_payload: payload })
    if (!error && status !== 0 && typeof data === 'boolean') return data ? 'sent' : 'skipped'
    if (error?.code === '23505') return 'duplicate'
    errors++
    console.error('[dmc-signed-overdue] scoped insert failed', { kind: SA_KIND, error: error ?? 'status 0' })
    return 'failed'
  }

  // The admin count goes first: a slow SA loop must not starve it, and a killed run still leaves it sent.
  let adminNotified = 0
  if (overdue.length > 0) {
    try {
      // Strict: a failed registry or recipient read throws (counted below) instead of reading as "nobody to tell".
      const dispatch = await resolveDispatch('personal', ADMIN_KIND, {}, 'sa-payroll', true)
      // skip = switched off in Settings; legacy = not routed. Either way nothing: there is no legacy audience and falling back to every admin
      // would put store names in front of admins outside Manhour.
      if (dispatch.mode === 'registry') {
        const recipients = (await recipientsWhoCanViewDmc(sb, dispatch.recipientIds, { strict: true })).filter((rid) => !adminSentToday.has(rid))
        const stores = new Set(overdue.map((r) => r.detachmentId)).size
        const copy = overdueAdminCopy(stores)
        for (const rid of recipients) {
          const res = await insertOne({ recipient_id: rid, kind: ADMIN_KIND, payload: { count: stores, as_of: today, title: copy.title, body: copy.body, source: 'cron' } })
          if (res === 'sent') adminNotified++
        }
      }
    } catch (e) {
      errors++
      console.error('[dmc-signed-overdue] admin count notice failed', { error: e })
    }
  }

  // The audience depends on the employee only (not on the store-period), and DMC write ownership on the login only: look each up once per run.
  const audiences = new Map<string, Promise<string[]>>()
  const audienceOf = (employeeId: string, own: string[]) => {
    let p = audiences.get(employeeId)
    if (!p) {
      // Strict: a registry or recipient read failure throws (counted per store-period below) instead of falling back to the unchecked logins.
      p = resolveDispatch('personal', SA_KIND, { subjectGuardUserIds: own }, 'sa-payroll', true)
        .then((d) => (d.mode === 'registry' ? d.recipientIds : []))
      audiences.set(employeeId, p)
    }
    return p
  }
  const owned = new Map<string, Promise<Set<string> | null>>()
  const ownedStoresOf = (login: string) => {
    let p = owned.get(login)
    if (!p) {
      // A login that cannot attach a copy to the store (admin-tier, not an SA, primary on another SA row) is not told about it. Fails closed:
      // a failed lookup sends that login nothing and counts once.
      p = Promise.resolve(sb.rpc('dmc_owner_detachment_ids', { p_actor: login, p_for_write: true })).then(({ data, error }: { data: unknown; error: unknown }) => {
        if (error || !Array.isArray(data)) throw error ?? new Error('ownership lookup failed')
        return new Set<string>(data as string[])
      }).catch((e: unknown) => {
        errors++
        console.error('[dmc-signed-overdue] ownership lookup failed', { error: e })
        return null
      })
      owned.set(login, p)
    }
    return p
  }

  for (const r of saOverdue) {
    for (const employeeId of saEmployeeIds[r.detachmentId] ?? []) {
      try {
        const own = logins.get(employeeId) ?? []
        if (own.length === 0) continue
        const candidates = await audienceOf(employeeId, own)
        const targets: string[] = []
        for (const t of candidates) if ((await ownedStoresOf(t))?.has(r.detachmentId)) targets.push(t)
        const fresh = targets.filter((t) => !alreadySent.has(sentKey(t, r)))
        skipped += targets.length - fresh.length
        if (fresh.length === 0) continue
        const copy = overdueSaCopy(r)
        const payload = {
          detachment_id: r.detachmentId, detachment_name: r.detachmentName, client_id: r.clientId, client_name: r.clientName, period_code: r.periodCode,
          period_start: r.periodStart, period_end: r.periodEnd, due_date: r.dueDate, title: copy.title, body: copy.body, source: 'cron',
        }
        for (const t of fresh) {
          // The per-login memo above only pre-filters; a store can be reassigned mid-run, so the scope check and the insert are ONE database statement
          // (dmc_insert_signed_overdue_notice): true = sent, false = the store left the login's scope (skipped, no error), 23505 = already sent.
          const res = await insertScoped(t, r.detachmentId, payload)
          if (res === 'failed') continue
          if (res === 'skipped') { skipped++; continue }
          alreadySent.add(sentKey(t, r))
          if (res === 'sent') sent++
          else skipped++
        }
      } catch (e) {
        errors++
        console.error('[dmc-signed-overdue] target failed', { detachment_id: r.detachmentId, period_code: r.periodCode, error: e })
      }
    }
  }

  return { overdue: overdue.length, sent, skipped, errors, adminNotified }
}
