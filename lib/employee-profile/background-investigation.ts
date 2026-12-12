export type ClearanceRow = {
  nbi_clearance_date: string | null
  police_clearance_date: string | null
  barangay_clearance_date: string | null
  drug_test_date: string | null
  neighborhood_check_done: boolean
}

export type CharacterReference = { name: string; relationship: string; contact: string }

export function clearanceCompleteness(row: ClearanceRow): { done: number; total: number; missing: string[] } {
  const checks: [string, boolean][] = [
    ['NBI', !!row.nbi_clearance_date],
    ['Police', !!row.police_clearance_date],
    ['Barangay', !!row.barangay_clearance_date],
    ['Drug test', !!row.drug_test_date],
    ['Neighborhood', row.neighborhood_check_done],
  ]
  const missing = checks.filter(([, ok]) => !ok).map(([name]) => name)
  return { done: checks.length - missing.length, total: checks.length, missing }
}

/** Parse a textarea of `Name | Relationship | Contact` lines into objects. */
export function parseCharacterReferences(text: string): CharacterReference[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [name = '', relationship = '', contact = ''] = line.split('|').map((s) => s.trim())
      return { name, relationship, contact }
    })
    .filter((ref) => ref.name.length > 0)
}
