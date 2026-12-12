import { UNGROUPED_LABEL } from './label'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type GroupLogRow = {
  id: number; run_id: string; kind: string; detachment_id: string | null; old_detachment_id: string | null
  old_group: number | null; new_group: number | null; old_name: string | null; new_name: string | null
  trigger_source: string; actor: string | null; created_at: string
}
export type GroupHistoryRun = { runId: string; at: string; source: string; actor: string; lines: string[] }

/** The loader reads this many newest log rows; reaching it means older history may be cut off. */
export const HISTORY_ROW_CAP = 300

const g = (n: number | null) => (n == null ? UNGROUPED_LABEL : `Group ${n}`)

const SOURCE: Record<string, string> = {
  activation: 'Switched on', 'activation-check': 'Switched on', commit: 'Saved elsewhere (Supervisors / branch edit)',
  'rpc:move': 'Move', 'rpc:reassign': 'Reassign', 'rpc:rename': 'Rename', 'rpc:reliever': 'Reliever',
  sa_post_join: 'SA added to a store (joined the SA\'s group)',
}

export function describeLogRow(r: GroupLogRow, branchName: (id: string | null) => string): string {
  switch (r.kind) {
    case 'branch': return `${branchName(r.detachment_id)}: ${g(r.old_group)} → ${g(r.new_group)}`
    case 'terminated_cleared': return `${branchName(r.detachment_id)}: left ${g(r.old_group)} (terminated)`
    case 'name':
      if (r.old_group !== r.new_group) return `Name “${r.old_name ?? '—'}” moved ${g(r.old_group)} → ${g(r.new_group)}`
      if (r.new_name == null) return `${g(r.old_group)} name “${r.old_name ?? '—'}” cleared`
      return `${g(r.old_group)} renamed “${r.old_name ?? '—'}” → “${r.new_name}”`
    case 'name_dropped': return `Name “${r.old_name ?? '—'}” dropped (${g(r.old_group)} no longer exists)`
    case 'reliever':
      if (r.old_group !== r.new_group) return `Reliever ${branchName(r.detachment_id)} moved ${g(r.old_group)} → ${g(r.new_group)}`
      return `${g(r.old_group)} reliever: ${branchName(r.old_detachment_id)} → ${branchName(r.detachment_id)}`
    case 'reliever_dropped': return `Reliever ${branchName(r.old_detachment_id)} dropped from ${g(r.old_group)}`
    default: return `${r.kind} ${g(r.old_group)} → ${g(r.new_group)}`
  }
}

/** Manila wall-clock, e.g. "Oct 5, 2026, 10:30 AM" — via the shared helper so Safari agrees with the server. */
const manila = (iso: string) => formatPhtDateTime(iso, 'medium')

export function groupHistoryRuns(
  rows: GroupLogRow[], branchName: (id: string | null) => string, actorName: (id: string | null) => string,
): GroupHistoryRun[] {
  const byRun = new Map<string, GroupLogRow[]>()
  for (const r of [...rows].sort((a, b) => b.id - a.id)) {
    const list = byRun.get(r.run_id) ?? []
    list.push(r)
    byRun.set(r.run_id, list)
  }
  return [...byRun.entries()].map(([runId, list]) => {
    const ordered = [...list].sort((a, b) => a.id - b.id)
    return {
      runId,
      at: manila(ordered[0].created_at),
      source: SOURCE[ordered[0].trigger_source] ?? ordered[0].trigger_source,
      actor: actorName(ordered[0].actor),
      lines: ordered.map((r) => describeLogRow(r, branchName)),
    }
  })
}
