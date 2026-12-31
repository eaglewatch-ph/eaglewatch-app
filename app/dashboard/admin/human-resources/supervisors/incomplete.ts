// "Incomplete info": who has a gap in their supervisor record, and which. Client-safe.
import { positionRank, type Position } from '@/lib/allowance/types'

/** One assignment on the roster. `periodId` / `positionSince` come from the open position period, when there is one. */
export interface IncompleteSite {
  detachmentId: string
  detachmentName: string
  position: string
  allowanceMissing: boolean
  periodId: number | null
  positionSince: string | null
}

export interface IncompletePerson {
  employeeId: string
  name: string | null
  code: string | null
  joinedOn: string | null
  supervisorSince: string | null
  noLogin: boolean
  /** The day they were promoted in the app, offered when "Supervisor since" is empty. */
  promotedOn: string | null
  sites: IncompleteSite[]
}

export const missingSince = (p: IncompletePerson): boolean => !p.supervisorSince
export const missingAllowance = (p: IncompletePerson): boolean => p.sites.some((s) => s.allowanceMissing)
export const missingPositionSince = (p: IncompletePerson): boolean => p.sites.some((s) => s.periodId !== null && !s.positionSince)

/** What "All" and the tab's number count. "In this position since" starts empty for everyone, so it has its own chip. */
export const isIncomplete = (p: IncompletePerson): boolean => missingSince(p) || missingAllowance(p) || p.noLogin

export const topPosition = (p: IncompletePerson): string =>
  [...p.sites].sort((a, b) => positionRank(a.position as Position) - positionRank(b.position as Position))[0]?.position ?? ''
