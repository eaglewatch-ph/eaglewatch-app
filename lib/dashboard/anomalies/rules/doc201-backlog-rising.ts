import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getRisingBacklogDetachments } from '@/lib/dashboard/doc201-backlog-rising'
import { DOC201_RISING_MIN_BACKLOG, DOC201_RISING_MONTHS } from '@/lib/doc201/backlog-rising'

const KEY = 'doc201-backlog-rising'
const LABEL = 'Detachments whose 201 backlog is climbing'
const DRILL = '/dashboard/admin/anomalies/doc201-backlog-rising'
const CLASSIFICATION = 'operations' as const

// A site can carry a big 201 backlog and still be FIXING it — doc201-expired-load
// flags size, and size alone says nothing about direction. This rule is the
// derivative: sites that went UP DOC201_RISING_MONTHS months running. A pile
// that is shrinking is work in progress; a pile that has grown every month is
// a site where nobody is chasing.
//
// ⚠️ The streak is counted over EXACT months only. Pre-Jul-2026 figures are
// reconstruction estimates that undercount, so the series slopes upward on its
// own there and a streak spanning the boundary would fire on the method rather
// than on the site (see lib/doc201/backlog-rising.ts).
//
// ⚠️ That leaves TWO exact months today = one delta, so this rule genuinely
// cannot fire until a third exact month lands. It SAYS SO in its subtitle
// rather than reporting a permanent, reassuring "0 flagged" — "nothing is
// wrong" and "I cannot tell you yet" are different answers.
export const doc201BacklogRisingRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    let result
    try {
      result = await getRisingBacklogDetachments(supabase, today)
    } catch {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const { rows, readiness } = result

    // Not enough exact history yet. Reported as an INFO subtitle on a zero
    // count, not as `unavailable` — the read succeeded, the data is simply too
    // young, and `unavailable` would read as a broken query.
    if (!readiness.ready) {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        subtitle: readiness.note,
        subtitleTone: 'info',
      }
    }

    const items: AnomalyItem[] = rows.map((r) => ({
      id: r.detachmentId,
      name: r.detachmentName,
      href: `/dashboard/admin/deployment/expiring-files/detachment/${r.detachmentId}`,
      subText:
        `up ${r.streak} month${r.streak === 1 ? '' : 's'} running · ` +
        `+${r.added} since ${r.months[0]} · ${r.latest} expired now`,
      // Longer than the minimum streak means it has been ignored through more
      // than one review cycle.
      severity: r.streak > DOC201_RISING_MONTHS ? 'danger' : 'warn',
    }))

    const count = items.length
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: count === 0 ? 'ok' : items.some((i) => i.severity === 'danger') ? 'danger' : 'warn',
      items,
      drillHref: DRILL,
      subtitle:
        count > 0
          ? `Backlog up ${DOC201_RISING_MONTHS}+ months running, ≥${DOC201_RISING_MIN_BACKLOG} expired docs`
          : undefined,
    }
  },
}
