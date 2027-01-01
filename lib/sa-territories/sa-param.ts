// `?sa=` on Territories: an SA's name as the Dashboard's store list wrote it (employees.full_name), or `none` for the
// stores nobody covers. Resolved against the Territories classifier's SAs. Pure and client-safe.
import type { ClassifiedStore, TerritorySa } from './types'
import { UNASSIGNED_KEY } from './view'

export const SA_PARAM = 'sa'
const SA_NONE = 'none'

export interface SaParamTarget {
  /** The SA row to open (`SaGroup.key`); null = open none. */
  key: string | null
  /** The name that picks no single SA with a row of their own, for the notice. */
  unknownName: string | null
}

const nameKey = (name: string) => name.replace(/\s+/g, '').toLowerCase()

export function resolveSaParam(param: string | null, sas: readonly TerritorySa[], stores: readonly ClassifiedStore[]): SaParamTarget {
  if (!param) return { key: null, unknownName: null }
  if (param === SA_NONE) return { key: UNASSIGNED_KEY, unknownName: null }
  const wanted = nameKey(param)
  const named = sas.filter((s) => nameKey(s.name) === wanted)
  // A name two SAs share picks neither. An SA whose only stores are under "Needs review" has no row to open.
  const id = named.length === 1 ? named[0].employeeId : null
  const hasRow = stores.some((c) => c.assignee.kind === 'sa' && c.assignee.employeeId === id && !c.store.needsReview)
  return id && hasRow ? { key: id, unknownName: null } : { key: null, unknownName: param }
}
