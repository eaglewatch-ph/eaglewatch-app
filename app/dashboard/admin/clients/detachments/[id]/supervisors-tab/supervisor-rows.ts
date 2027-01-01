// The one row per person that the Supervisors list and its side panel read: the assignment, the computed allowance and the
// person's two dates, joined from the tab's load. Pure, client-safe.

import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import { SUPPORT_POSITIONS, type Position } from '@/lib/allowance/types'
import { formatAllowance } from '@/lib/allowance/format'
import { classifyAllowanceStatus, standardToNumber } from '@/lib/allowance/status-rule'
import type { StatusTone } from '@/components/ui/status-chip'
import type { OtherSite, StoredAmounts, SupervisorsTabData } from './data'

export const SA = 'Security Assistant'

export interface PersonRow {
  id: string
  name: string
  status: string | null
  /** Which AWOL notice they are on, for the status badge. */
  noticeSequence: number | null
  position: string | null
  shift: string | null
  label: string | null
  supervisorSince: string | null
  joinedOn: string | null
  positionSince: string | null
  otherSites: OtherSite[]
  /** Null when the allowance computation has no row for this assignment (e.g. no position). */
  computed: ComputedSupervisorRow | null
  /** The amounts on file for this site, computed row or not. */
  stored: StoredAmounts | null
}

/** In the order the tab loader sorted the assignments: position, shift, name. */
export function buildPersonRows(data: Pick<SupervisorsTabData, 'assignedSupervisors' | 'rows' | 'supervisors' | 'people'>): PersonRow[] {
  const computed = new Map(data.rows.map((r) => [r.employee_id, r]))
  const names = new Map(data.supervisors.map((s) => [s.id, s.full_name]))
  return data.assignedSupervisors.map((a) => {
    const detail = data.people[a.employee_id]
    return {
      id: a.employee_id,
      name: names.get(a.employee_id) ?? computed.get(a.employee_id)?.full_name ?? '—',
      status: a.status ?? null,
      noticeSequence: a.awol_notice_sequence ?? null,
      position: a.position,
      shift: a.shift,
      label: a.promotion_order_label,
      supervisorSince: detail?.supervisor_since ?? a.start_date ?? null,
      joinedOn: detail?.joined_on ?? null,
      positionSince: detail?.position_since ?? null,
      otherSites: detail?.other_sites ?? [],
      computed: computed.get(a.employee_id) ?? null,
      stored: detail?.stored ?? null,
    }
  })
}

export const shiftText = (shift: string | null): string => (shift === 'DS' ? 'Day' : shift === 'NS' ? 'Night' : '')

export const isSupport = (position: string | null): boolean => !!position && SUPPORT_POSITIONS.has(position as Position)

export interface AllowanceChip {
  tone: StatusTone
  text: string
}

/** The chip beside a recorded amount. null = nothing to say (a Security Assistant with no amount, a row counted on a main).
 *  An amount with nothing to grade it against (a reliever's pro-rated standard) is "Recorded"; the grading is status-rule.ts. */
export function allowanceChip(position: string | null, total: number | null, excess: number | null, standard: string | null): AllowanceChip | null {
  if (total === null) return position === SA ? null : { tone: 'warning', text: 'Not recorded' }
  if (excess === null) return { tone: 'neutral', text: 'Recorded' }
  if (excess === 0) return { tone: 'success', text: 'Matches' }
  const status = classifyAllowanceStatus(excess, standardToNumber(standard))
  const tone: StatusTone = status === 'green' ? 'success' : status === 'yellow' ? 'warning' : status === 'red' ? 'danger' : 'neutral'
  return { tone, text: `${formatAllowance(String(Math.abs(excess)))} ${excess < 0 ? 'short' : 'over'}` }
}

export function rowChip(row: PersonRow): AllowanceChip | null {
  const c = row.computed
  if (!c || c.pool?.kind === 'counted-on-main') return null
  return allowanceChip(row.position, c.total_actual, c.excess_lacking, c.standard)
}

const amount = (value: string): string => formatAllowance(value).replace(/^₱/, '')

/** "Client 2,000 · Agency 1,500": what is recorded on this row. A short row names the side with nothing. */
export function amountsText(client: string | null, agency: string | null, short: boolean): string {
  const part = (label: string, value: string | null) => (value ? `${label} ${amount(value)}` : short ? `${label} none` : null)
  if (!client && !agency) return ''
  return [part('Client', client), part('Agency', agency)].filter(Boolean).join(' · ')
}
