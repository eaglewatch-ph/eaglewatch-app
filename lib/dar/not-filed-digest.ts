// lib/dar/not-filed-digest.ts
//
// Pure builder for the morning "DAR not filed" admin digest. Takes the rows of
// the `dar_not_filed_digest_v2(p_work_date)` RPC and decides whether to fire and
// what to say. No I/O — the cron route (app/api/cron/dar-not-filed-digest)
// owns the registry gate, cursor and notifyAdmins call.
//
// Body entries are joined with '\n': the admin inbox renders bodies through
// ExpandableBody (whitespace-pre-line), and the admin bell does the same.
import { formatShortDatePHT } from '@/lib/datetime/pht'

export type NotFiledDigestRow = {
  detachment_id: string
  detachment_name: string
  category: 'filed' | 'cannot_file' | 'not_yet_due' | 'missed'
  deadline_at: string
  /** Latest submitted/amended DAR on or before the work date and on/after the site's enable date (filings before dar_enabled_at are ignored); null = never filed. */
  last_filed_date: string | null
  /** Days without a DAR from the shared rule (SQL dar_days_without_core); null = no count (e.g. legacy site never filed). */
  days_without: number | null
  never_filed: boolean
}

export type NotFiledDigestPayload = {
  work_date: string
  dar_url: string
  missed: { detachment_id: string; name: string; days_without: number | null; ever_filed: boolean }[]
  cannot_file: { detachment_id: string; name: string }[]
  not_yet_due: { detachment_id: string; name: string }[]
}

export type NotFiledDigest = {
  fire: boolean
  title: string
  body: string
  payload: NotFiledDigestPayload
}

const sites = (n: number) => `${n} site${n === 1 ? '' : 's'}`
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`

export function buildNotFiledDigest(rows: NotFiledDigestRow[], workDate: string): NotFiledDigest {
  const of = (c: NotFiledDigestRow['category']) => rows.filter((r) => r.category === c)

  const missed = of('missed').map((r) => ({
    detachment_id: r.detachment_id,
    name: r.detachment_name,
    days_without: r.days_without,
    ever_filed: !r.never_filed,
  }))
  const ref = (r: NotFiledDigestRow) => ({ detachment_id: r.detachment_id, name: r.detachment_name })
  const cannot_file = of('cannot_file').map(ref)
  const not_yet_due = of('not_yet_due').map(ref)

  const fire = missed.length > 0 || cannot_file.length > 0
  const title = missed.length > 0
    ? `DAR not filed for ${formatShortDatePHT(workDate)} — ${sites(missed.length)}`
    : `DAR can't be filed at ${sites(cannot_file.length)} (no active posts)`

  const lines = missed.map((m) => {
    if (!m.ever_filed) return m.days_without === null ? `${m.name} — never filed` : `${m.name} — never filed · ${days(m.days_without)}`
    return m.days_without === null ? `${m.name} — without a DAR` : `${m.name} — ${days(m.days_without)} without a DAR`
  })
  if (cannot_file.length > 0) lines.push(`Can't file (no active posts): ${cannot_file.map((c) => c.name).join(', ')}`)
  if (not_yet_due.length > 0) lines.push(`Not yet due: ${not_yet_due.map((c) => c.name).join(', ')}`)

  return {
    fire,
    title,
    body: lines.join('\n'),
    payload: {
      work_date: workDate,
      dar_url: `/dashboard/admin/manhour/dar?date=${workDate}`,
      missed,
      cannot_file,
      not_yet_due,
    },
  }
}
