// Pure builders for the DDO command-center dashboard. Server reader lives in
// lib/ddo/dashboard-data.ts; the page/export route apply filter+sort+paginate.

import { ddoCoversToday } from '@/lib/ddo/format'
import { ddoComplianceStatus, type DdoStatus } from '@/lib/ddo/compliance'

export type { DdoStatus }

export type DdoDetInput = {
  id: string
  name: string
  client: string
  area: string | null
  email: string | null
  emailPaused: boolean
  detachmentPaused: boolean | null
  autoEmailEnabled: boolean // resolved cadence enabled (client/site)
  emailDay: number          // resolved cadence day-of-month
}

export type DdoRecInput = {
  id: string
  detachment_id: string
  ddo_no: string
  period_start: string
  period_end: string
  period_label: string
  issued_date: string
  voided_at: string | null
  last_emailed_at: string | null
  last_emailed_to: string[] | null
  last_email_status: string | null
}

export type DdoDashboardRow = {
  detachmentId: string
  name: string
  client: string
  area: string | null
  email: string | null
  status: DdoStatus
  hasCurrentDdo: boolean
  /** The non-voided DDO covering today (for per-row Print), if any. */
  currentDdoId: string | null
  currentDdoNo: string | null
  /** The newest non-voided DDO by issued_date (for the "Last DDO" column). */
  lastDdo: { ddoNo: string; periodLabel: string; issuedDate: string } | null
  /** Email stamp of the CURRENT DDO (what the Email button sends), if any. */
  lastEmailedAt: string | null
  lastEmailedTo: string[] | null
  /** 'sent' | 'failed' | null. 'failed' drives the bounce flag. */
  lastEmailStatus: string | null
  /** True when an open ddo_regen_requests row exists for this detachment (PR B). */
  regenRequested: boolean
  /** Resolved per-row DDO-email pause (site override + client inherit; excludes the global switch). */
  emailPaused: boolean
  /** Raw per-site override (null=inherit, true=pause, false=force-send) — for the inline pause control. */
  detachmentPaused: boolean | null
  /** Resolved auto-email cadence enabled (client default + site override). */
  autoEmailEnabled: boolean
  /** Resolved auto-email day-of-month (site day → client day → default 1). */
  emailDay: number
}

export type DdoDashboardFilter = {
  status?: DdoStatus | 'all'
  client?: string
  area?: string
  q?: string
  emailPaused?: boolean
  autoEmail?: boolean
}

export function buildDdoDashboardRows(
  dets: DdoDetInput[],
  recs: DdoRecInput[],
  today: string,
  dueDay: number,
  regenByDet?: Set<string>,
): DdoDashboardRow[] {
  const byDet = new Map<string, DdoRecInput[]>()
  for (const r of recs) {
    if (r.voided_at) continue
    const arr = byDet.get(r.detachment_id)
    if (arr) arr.push(r)
    else byDet.set(r.detachment_id, [r])
  }
  return dets.map((d) => {
    const list = byDet.get(d.id) ?? []
    const sorted = [...list].sort((a, b) =>
      a.issued_date < b.issued_date ? 1 : a.issued_date > b.issued_date ? -1 : 0,
    )
    const latest = sorted[0] ?? null
    const current = sorted.find((r) => ddoCoversToday(r.period_start, r.period_end, today)) ?? null
    const hasCurrentDdo = current != null
    return {
      detachmentId: d.id,
      name: d.name,
      client: d.client,
      area: d.area,
      email: d.email,
      status: ddoComplianceStatus(hasCurrentDdo, today, dueDay),
      hasCurrentDdo,
      currentDdoId: current?.id ?? null,
      currentDdoNo: current?.ddo_no ?? null,
      lastEmailedAt: current?.last_emailed_at ?? null,
      lastEmailedTo: current?.last_emailed_to ?? null,
      lastEmailStatus: current?.last_email_status ?? null,
      lastDdo: latest
        ? { ddoNo: latest.ddo_no, periodLabel: latest.period_label, issuedDate: latest.issued_date }
        : null,
      regenRequested: regenByDet?.has(d.id) ?? false,
      emailPaused: d.emailPaused,
      detachmentPaused: d.detachmentPaused,
      autoEmailEnabled: d.autoEmailEnabled,
      emailDay: d.emailDay,
    }
  })
}

export function filterDdoRows(rows: DdoDashboardRow[], filter: DdoDashboardFilter): DdoDashboardRow[] {
  let out = rows
  if (filter.status && filter.status !== 'all') out = out.filter((r) => r.status === filter.status)
  if (filter.client) out = out.filter((r) => r.client === filter.client)
  if (filter.area) out = out.filter((r) => r.area === filter.area)
  if (filter.emailPaused !== undefined) out = out.filter((r) => r.emailPaused === filter.emailPaused)
  if (filter.autoEmail !== undefined) out = out.filter((r) => r.autoEmailEnabled === filter.autoEmail)
  if (filter.q) {
    const q = filter.q.trim().toLowerCase()
    if (q) out = out.filter((r) => r.name.toLowerCase().includes(q) || r.client.toLowerCase().includes(q))
  }
  return out
}

const STATUS_ORDER: Record<DdoStatus, number> = { overdue: 0, due: 1, current: 2 }

export function sortDdoRows(rows: DdoDashboardRow[]): DdoDashboardRow[] {
  return [...rows].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name),
  )
}

export function summarizeDdoCounts(rows: DdoDashboardRow[]): {
  current: number; due: number; overdue: number; total: number
} {
  const c = { current: 0, due: 0, overdue: 0, total: rows.length }
  for (const r of rows) c[r.status]++
  return c
}

/** Parse the command-center "email" URL param into the emailPaused filter tri-state. */
export function parseEmailPauseParam(v: string | null | undefined): boolean | undefined {
  return v === 'paused' ? true : v === 'active' ? false : undefined
}

/** Parse the command-center "autoemail" URL param into the autoEmail filter tri-state. */
export function parseAutoEmailParam(v: string | null | undefined): boolean | undefined {
  return v === 'on' ? true : v === 'off' ? false : undefined
}
