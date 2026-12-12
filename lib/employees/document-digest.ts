// lib/employees/document-digest.ts
// Pure builders for the daily document-expiry digest. No I/O — the sweep feeds
// these DigestLines and dispatches the results via notifyAdmins/notifySupervisors.

export type DigestLine = {
  detachmentId: string | null
  detachmentName: string
  employeeName: string
  docLabel: string
  tier: number       // a reminder_days value, or -1 for expired
  expired: boolean
}

// Cap the admin digest by NUMBER OF DOCUMENTS, not by total lines — detachment
// group headers shouldn't eat into the budget (a digest spread across many small
// sites was truncating real documents to make room for "— Site —" headers). 100
// is generous headroom; overflow is surfaced as "…and N more documents".
const ADMIN_DOC_CAP = 100
const SUPERVISOR_NAME_CAP = 10

/** Human phrase for a line's timing, e.g. "expired" or "in 30 days". */
export function lineTiming(l: Pick<DigestLine, 'expired' | 'tier'>): string {
  return l.expired ? 'expired' : `in ${l.tier} day${l.tier === 1 ? '' : 's'}`
}

function docLineText(l: DigestLine): string {
  return `${l.employeeName} — ${l.docLabel} — ${lineTiming(l)}`
}

/** Admin digest — one per run. Null when there are zero lines (no "nothing to
 *  report" email). Grouped by detachment name, capped at 50 lines. */
export function buildAdminDigest(lines: DigestLine[]): { title: string; body: string } | null {
  if (lines.length === 0) return null
  const expired = lines.filter((l) => l.expired).length
  const title = `Document expiry digest — ${lines.length} document${lines.length === 1 ? '' : 's'}` +
    (expired > 0 ? ` (${expired} expired)` : '')

  const groups = new Map<string, DigestLine[]>()
  for (const l of lines) {
    const name = l.detachmentName || 'Unassigned'
    const list = groups.get(name)
    if (list) list.push(l)
    else groups.set(name, [l])
  }
  // Emit whole groups until the document budget runs out; a header is only
  // written when at least one of its documents is shown, so a truncated digest
  // never ends on a dangling "— Site —" with nothing under it.
  const out: string[] = []
  let shownDocs = 0
  for (const [name, group] of groups) {
    if (shownDocs >= ADMIN_DOC_CAP) break
    const take = group.slice(0, ADMIN_DOC_CAP - shownDocs)
    out.push(`— ${name} —`)
    for (const l of take) out.push(docLineText(l))
    shownDocs += take.length
    if (take.length < group.length) break  // budget hit mid-group
  }
  const hiddenDocs = lines.length - shownDocs
  const body = out.join('\n') +
    (hiddenDocs > 0 ? `\n…and ${hiddenDocs} more document${hiddenDocs === 1 ? '' : 's'}` : '')
  return { title, body }
}

/** One supervisor digest per detachment that has crossings. Lines with no
 *  detachment are covered only by the admin digest. Capped at 10 names. */
export function buildSupervisorDigests(lines: DigestLine[]): Map<string, { title: string; body: string }> {
  const byDet = new Map<string, DigestLine[]>()
  for (const l of lines) {
    if (!l.detachmentId) continue
    const list = byDet.get(l.detachmentId)
    if (list) list.push(l)
    else byDet.set(l.detachmentId, [l])
  }
  const out = new Map<string, { title: string; body: string }>()
  for (const [detId, group] of byDet) {
    const n = group.length
    const expired = group.filter((l) => l.expired).length
    const title = `${n} document${n === 1 ? '' : 's'} expiring` + (expired > 0 ? ` (${expired} expired)` : '')
    const shown = group.slice(0, SUPERVISOR_NAME_CAP)
    const extra = n - shown.length
    const body = shown.map(docLineText).join('\n') + (extra > 0 ? `\n…and ${extra} more` : '')
    out.set(detId, { title, body })
  }
  return out
}
