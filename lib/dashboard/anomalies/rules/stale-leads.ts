// lib/dashboard/anomalies/rules/stale-leads.ts
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { THRESHOLDS } from '../thresholds'
import { selectStaleLeads, type StaleLeadInput } from './stale-leads-pure'
import { INQUIRY_TAXONOMY, APPLICATION_TAXONOMY } from '@/lib/website-leads/types'

const INQUIRY_TERMINAL = new Set(['won', 'lost'])
const APPLICATION_TERMINAL = new Set(['hired', 'rejected'])
// Derived from the canonical website-leads taxonomy (single source of truth — no label drift).
const STAGE_LABELS: Record<string, string> = Object.fromEntries(
  [...INQUIRY_TAXONOMY, ...APPLICATION_TAXONOMY].map((t) => [t.id, t.label]),
)

function lastTouchMs(createdAt: string, history: unknown[]): number {
  let latest = Date.parse(createdAt)
  for (const h of Array.isArray(history) ? history : []) {
    const entry = h as { at?: string } | null
    const t = Date.parse(entry?.at ?? '')
    if (Number.isFinite(t) && t > latest) latest = t
  }
  return latest
}

const KEY = 'stale-leads'
const LABEL = 'Stale website leads'
const DRILL = '/dashboard/admin/anomalies/stale-leads'
const CLASSIFICATION = 'website-leads' as const

export const staleLeadsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    const base = {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      drillHref: DRILL,
    }

    const [inq, app] = await Promise.all([
      (supabase as any).from('website_inquiries')
        .select('id, created_at, status, company, meta')
        .not('status', 'in', '(won,lost)')
        .limit(2000),
      (supabase as any).from('website_applications')
        .select('id, created_at, status, full_name, meta')
        .not('status', 'in', '(hired,rejected)')
        .limit(2000),
    ])

    if (inq.error || app.error) {
      return { ...base, count: 0, severity: 'ok', items: [], unavailable: true }
    }

    const inputs: StaleLeadInput[] = []

    for (const r of inq.data ?? []) {
      const meta = (r.meta ?? {}) as Record<string, unknown>
      inputs.push({
        id: r.id,
        funnel: 'inquiry',
        name: r.company || '(no company)',
        stageLabel: STAGE_LABELS[r.status] ?? r.status,
        createdAtMs: Date.parse(r.created_at),
        lastTouchMs: lastTouchMs(r.created_at, (meta.status_history as unknown[]) ?? []),
        terminal: INQUIRY_TERMINAL.has(r.status),
        surveyDateStr: typeof (meta.survey as Record<string, unknown>)?.date === 'string'
          ? ((meta.survey as Record<string, unknown>).date as string)
          : null,
        proposalSentAtMs: meta.proposal_sent_at
          ? Date.parse(meta.proposal_sent_at as string)
          : null,
      })
    }

    for (const r of app.data ?? []) {
      const meta = (r.meta ?? {}) as Record<string, unknown>
      inputs.push({
        id: r.id,
        funnel: 'application',
        name: r.full_name || '(no name)',
        stageLabel: STAGE_LABELS[r.status] ?? r.status,
        createdAtMs: Date.parse(r.created_at),
        lastTouchMs: lastTouchMs(r.created_at, (meta.status_history as unknown[]) ?? []),
        terminal: APPLICATION_TERMINAL.has(r.status),
        surveyDateStr: null,
        proposalSentAtMs: null,
      })
    }

    const stale = selectStaleLeads(inputs, { nowMs: Date.now(), thresholdDays: THRESHOLDS.staleLeadDays })
    const items: AnomalyItem[] = stale.map((s) => ({
      id: s.id,
      name: `${s.name} (${s.funnel})`,
      subText: `${s.stageLabel} · idle ${s.idleDays}d`,
      href: `/dashboard/admin/website-leads?tab=${s.funnel === 'inquiry' ? 'inquiries' : 'applications'}&row=${s.id}`,
      severity: s.idleDays > THRESHOLDS.staleLeadDays * 2 ? 'danger' : 'warn',
    }))

    const count = items.length
    const severity = count === 0 ? 'ok' : items.some((i) => i.severity === 'danger') ? 'danger' : 'warn'
    return { ...base, count, severity, items }
  },
}
