// lib/sa-payroll/corrections/fix-options.ts
// CLIENT-SAFE. What the Fix dialog offers for an open duty (the spec's table). There is no age math here:
// `onDutyNow` is computed on the server by splitOnDutyNow (the engine's structural pairableOpenIdx).

import { KINDS_FOR_OPEN } from './rules'
import type { CorrectionKind, FixOption, OpenKind } from './types'

const LABEL: Record<OpenKind, Record<CorrectionKind, Omit<FixOption, 'kind'> | null>> = {
  unpaired_start: {
    add_end: { label: 'Add End', prompt: 'I forgot my End, it was at __', needsTime: true },
    correct_time: { label: 'Correct Start time', prompt: null, needsTime: true },
    mark_day_off: { label: 'Mark as day off', prompt: null, needsTime: false },
    trash: { label: 'Trash (duplicate / mistake)', prompt: null, needsTime: false },
    add_start: null,
  },
  orphan_end: {
    add_start: { label: 'Add Start', prompt: 'I forgot my Start, it was at __', needsTime: true },
    correct_time: { label: 'Correct End time', prompt: null, needsTime: true },
    trash: { label: 'Trash (duplicate / mistake)', prompt: null, needsTime: false },
    add_end: null, mark_day_off: null,
  },
}

export function fixOptionsFor(open: { kind: OpenKind; onDutyNow: boolean }): { options: FixOption[] } {
  const options: FixOption[] = []
  for (const kind of KINDS_FOR_OPEN[open.kind]) {
    if (kind === 'add_end' && open.onDutyNow) continue // still on shift: an End cannot be added yet
    const o = LABEL[open.kind][kind]
    if (o) options.push({ kind, ...o })
  }
  return { options }
}
