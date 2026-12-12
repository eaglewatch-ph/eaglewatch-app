// lib/doc201/bring-originals-sheet.ts
// Pure builder of the supervisors' "hard copies to bring" checklist: per detachment, the guards whose paper originals HR still lacks (hard
// copy missing, a promise outstanding, or a supervisor holding it), each with the due date and who promised. Input = BringOriginalLine[]
// (./bring-original); output is plain data for lib/doc201/pdf/BringOriginalsPdf.tsx.
import type { BringOriginalLine } from '@/lib/doc201/bring-original'
import { staffTagLabel } from '@/lib/doc201/staff-tag'

export type BringSheetItem = { label: string; detail: string; tone: 'red' | 'amber' }
export type BringSheetGuard = {
  employeeId: string; name: string; guardCode: string | null
  /** "Supervisor" / "SA" / "Office" for a non-guard (the lists include them on purpose); absent for guards. Printed in brackets after the name. */
  roleTag?: string
  items: BringSheetItem[]
}
export type BringSheetDetachment = {
  detachmentId: string | null; detachmentName: string
  guards: BringSheetGuard[]
  counts: { guards: number; documents: number; overdue: number; unpromised: number }
}

const ROLE: Record<string, string> = { guard: 'the guard', supervisor: 'a supervisor', hr: 'HR' }

/** "promised by Nov 12 (the guard), 3d late" | "no date promised" | "with Ana since Nov 8, deliver to HR"; "(renewal pending)" appended when the paper belongs to a renewal awaiting approval. */
export function bringDetail(l: BringOriginalLine): string {
  let d: string
  if (l.possession === 'with_supervisor') d = `${l.text.replace(/^Original /, '').replace(/ — deliver to HR$/, '')}, deliver to HR`
  else if (l.dueDate) {
    const who = l.promiserName?.trim() || (l.promiserRole ? ROLE[l.promiserRole] : null)
    d = l.text.replace(/^Bring original — /, '') + (who ? ` (by ${who})` : '')
  } else d = 'no due date'
  return l.renewalPending ? `${d} (renewal pending)` : d
}

export function buildBringSheets(lines: BringOriginalLine[]): BringSheetDetachment[] {
  const byDet = new Map<string, BringOriginalLine[]>()
  for (const l of lines) { const k = l.detachmentId ?? ''; const a = byDet.get(k); if (a) a.push(l); else byDet.set(k, [l]) }
  return [...byDet.values()].map((ls) => {
    const guards = new Map<string, BringSheetGuard>()
    for (const l of ls) {
      const roleTag = staffTagLabel(l.employeeType)
      const g = guards.get(l.employeeId) ?? { employeeId: l.employeeId, name: l.guardName, guardCode: l.guardCode, ...(roleTag ? { roleTag } : {}), items: [] }
      g.items.push({ label: l.label, detail: bringDetail(l), tone: l.tone })
      guards.set(l.employeeId, g)
    }
    return {
      detachmentId: ls[0].detachmentId, detachmentName: ls[0].detachmentName ?? '(no detachment)',
      guards: [...guards.values()].sort((a, b) => a.name.localeCompare(b.name) || a.employeeId.localeCompare(b.employeeId)),
      counts: { guards: guards.size, documents: ls.length, overdue: ls.filter((l) => l.deadline === 'overdue').length, unpromised: ls.filter((l) => l.possession === 'with_guard' && !l.dueDate).length },
    }
  }).sort((a, b) => a.detachmentName.localeCompare(b.detachmentName))
}
