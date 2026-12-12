import type { PoolFigures } from '@/lib/demand/relievers'
import type { RosterCandidate, SourceBalance, TransferMode } from './types'

export function buildSourceBalance(detachmentId: string, detachmentName: string, f: PoolFigures): SourceBalance {
  // The figures are the source's POOL (a sub is judged with its main: spec §6.2), so a guard leaving a sub of a
  // well-staffed main does not "break" the source.
  const onDutyBefore = f.onDuty
  const onDutyAfter = onDutyBefore - 1
  const requiredManpower = f.neededToday
  return {
    detachmentId, detachmentName, onDutyBefore, onDutyAfter, requiredManpower,
    relieverStatus: f.status,
    breaksSource: onDutyAfter < requiredManpower,
  }
}

/**
 * Surplus mode keeps only transfers whose source site has a reliever EXCESS.
 * Candidates with a null `sourceBalance` (unknown source impact) are excluded
 * in surplus mode — an unknown balance is not treated as surplus.
 */
export function filterTransfers(transfers: RosterCandidate[], mode: TransferMode): RosterCandidate[] {
  if (mode === 'surplus') return transfers.filter((t) => t.sourceBalance?.relieverStatus === 'EXCESS')
  return transfers
}

export function sortTransfers(transfers: RosterCandidate[]): RosterCandidate[] {
  return [...transfers].sort((a, b) =>
    Number(b.overqualifiedAtSource) - Number(a.overqualifiedAtSource) ||
    b.fit.overall - a.fit.overall ||
    a.fullName.localeCompare(b.fullName))
}
