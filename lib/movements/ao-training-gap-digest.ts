// lib/movements/ao-training-gap-digest.ts
//
// Pure builder for the weekly "Assignment Orders filed over a training gap"
// admin digest (spec: training-assignment-gate, follow-up #7). Source rows:
// guard_movement_reports where movement_type = 'assignment_order' and
// training_warning IS NOT NULL, filed in the last 7 days — the cron route
// (app/api/cron/ao-training-gap-digest/route.ts) does that query and hands
// the resulting AoGapLine[] here; this module has no I/O.
//
// Mirrors buildAdminDigest (lib/employees/document-digest.ts): group by
// detachment under "— Detachment —" headers, cap by NUMBER OF ASSIGNMENT
// ORDERS (not lines, so headers don't eat the budget), and append a
// "…and N more" tail on overflow. Reuses trainingWarningSummary for the gap
// detail — never hand-roll that phrase here.

import { fmtDate } from './format'
import { trainingWarningSummary, type TrainingWarningSnapshot } from './training-warning'

export type AoGapLine = {
  guardName: string
  guardCode: string | null
  detachmentName: string
  effectiveDate: string | null
  warning: TrainingWarningSnapshot
}

// Cap the digest by NUMBER OF ASSIGNMENT ORDERS, not by total lines — group
// headers shouldn't eat into the budget. Mirrors ADMIN_DOC_CAP in
// lib/employees/document-digest.ts.
const AO_GAP_CAP = 100

/** One digest line: "Guard (code) — <trainingWarningSummary> — eff. <date>".
 *  The trailing "eff." segment is omitted when there's no effective date. */
function lineText(l: AoGapLine): string {
  const who = l.guardCode ? `${l.guardName} (${l.guardCode})` : l.guardName
  const eff = l.effectiveDate ? ` — eff. ${fmtDate(l.effectiveDate)}` : ''
  return `${who} — ${trainingWarningSummary(l.warning)}${eff}`
}

/** Weekly admin digest — one per run. Null when there are zero lines (a
 *  quiet week is not a failure; the cron route skips notifyAdmins entirely
 *  rather than sending an empty "nothing to report" email). Grouped by
 *  detachment name, capped at AO_GAP_CAP Assignment Orders. */
export function buildAoTrainingGapDigest(lines: AoGapLine[]): { title: string; body: string } | null {
  if (lines.length === 0) return null

  const title = `${lines.length} Assignment Order${lines.length === 1 ? '' : 's'} filed over a training gap this week`

  const groups = new Map<string, AoGapLine[]>()
  for (const l of lines) {
    const name = l.detachmentName || 'Unassigned'
    const list = groups.get(name)
    if (list) list.push(l)
    else groups.set(name, [l])
  }

  // Emit whole groups until the AO budget runs out; a header is only written
  // when at least one of its lines is shown, so a truncated digest never
  // ends on a dangling "— Detachment —" with nothing under it.
  const out: string[] = []
  let shown = 0
  for (const [name, group] of groups) {
    if (shown >= AO_GAP_CAP) break
    const take = group.slice(0, AO_GAP_CAP - shown)
    out.push(`— ${name} —`)
    for (const l of take) out.push(lineText(l))
    shown += take.length
    if (take.length < group.length) break  // budget hit mid-group
  }
  const hidden = lines.length - shown
  const body = out.join('\n') + (hidden > 0 ? `\n…and ${hidden} more` : '')
  return { title, body }
}
