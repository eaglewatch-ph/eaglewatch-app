import type { DdoDashboardRow } from './dashboard'

/** Pure: build the admin overdue-digest in-app title + body from the non-current
 *  rows. `variant='reminder'` produces the post-cutoff second-reminder copy. */
export function buildOverdueDigestMessage(
  rows: Pick<DdoDashboardRow, 'name'>[],
  variant: 'initial' | 'reminder' = 'initial',
): { title: string; body: string } {
  const n = rows.length
  const names = [...new Set(rows.map((r) => r.name))]
  const shown = names.slice(0, 5)
  const more = names.length - shown.length
  const list = shown.join(', ') + (more > 0 ? `, +${more} more` : '')
  const noun = n === 1 ? 'detachment is' : 'detachments are'
  if (variant === 'reminder') {
    return {
      title: `Second reminder: ${n} ${noun} still missing this month's Duty Detail Order`,
      body: `${n} active ${n === 1 ? 'detachment' : 'detachments'} still ${n === 1 ? 'has' : 'have'} no current DDO after the filing deadline: ${list}. Open the DDO command center to generate them.`,
    }
  }
  return {
    title: `${n} ${noun} missing this month's Duty Detail Order`,
    body: `${n} active ${n === 1 ? 'detachment has' : 'detachments have'} no current DDO at the filing deadline: ${list}. Open the DDO command center to generate them.`,
  }
}
