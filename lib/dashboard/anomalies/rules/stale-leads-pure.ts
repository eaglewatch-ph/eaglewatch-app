// lib/dashboard/anomalies/rules/stale-leads-pure.ts
// PURE selection of stale website leads. nowMs injected for determinism.
const DAY = 86_400_000
const PHT_OFFSET_MS = 8 * 3600 * 1000

export type StaleLeadInput = {
  id: string
  funnel: 'inquiry' | 'application'
  name: string
  stageLabel: string
  createdAtMs: number
  lastTouchMs: number
  terminal: boolean
  surveyDateStr: string | null      // 'yyyy-mm-dd' future survey suppresses the flag
  proposalSentAtMs: number | null   // recent proposal suppresses the flag
}

export type StaleLead = StaleLeadInput & { idleDays: number }

export function selectStaleLeads(
  rows: StaleLeadInput[],
  opts: { nowMs: number; thresholdDays: number },
): StaleLead[] {
  const { nowMs, thresholdDays } = opts
  const todayStr = new Date(nowMs + PHT_OFFSET_MS).toISOString().slice(0, 10) // PHT day (matches compute.ts)
  const out: StaleLead[] = []
  for (const r of rows) {
    if (r.terminal) continue
    const idleDays = Math.floor((nowMs - r.lastTouchMs) / DAY)
    if (idleDays <= thresholdDays) continue
    if (r.surveyDateStr && r.surveyDateStr >= todayStr) continue // pending survey
    if (r.proposalSentAtMs != null && nowMs - r.proposalSentAtMs <= thresholdDays * DAY) continue // recent proposal
    out.push({ ...r, idleDays })
  }
  return out.sort((a, b) => b.idleDays - a.idleDays)
}
