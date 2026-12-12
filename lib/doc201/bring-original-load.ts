// lib/doc201/bring-original-load.ts
// Loads the "Bring original" lines for a print/export surface through the projection (SECURITY INVOKER: pass the CALLER's client so
// the caller's RLS decides what they see). Reads the hard_missing projection in ONE statement (loadCopyStatusList: one consistent
// snapshot, no page boundary, only the columns the lines read); one detachment, or everything for the bulk pack.
// A failed read throws: a chase sheet that silently drops the need is worse than a failed download (the PDF routes answer a handled error).

import { loadCopyStatusList } from '@/lib/doc201/copy-status'
import { loadEmployeeTypes } from '@/lib/doc201/employee-types'
import { buildBringOriginalLines, type BringOriginalLine } from '@/lib/doc201/bring-original'

export async function loadBringOriginalLines(
  supabase: any, args: { today: string; detachmentId?: string | null; withEmployeeTypes?: boolean },
): Promise<BringOriginalLine[]> {
  const rows = await loadCopyStatusList(supabase, { today: args.today, detachmentId: args.detachmentId ?? null, filter: 'hard_missing' })
  const lines = buildBringOriginalLines(rows, args.today)
  if (!args.withEmployeeTypes) return lines
  // The checklist names people, so a supervisor / SA / office name carries the role tag (the projection has no employee_type; see ./employee-types).
  const types = await loadEmployeeTypes(supabase, lines.map((l) => l.employeeId))
  return lines.map((l) => ({ ...l, employeeType: types.get(l.employeeId) ?? null }))
}
