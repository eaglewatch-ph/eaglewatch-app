// Pure core of "Import Client IDs" (spec §3.4, §5). No I/O, browser-safe: the server builds the preview, the browser
// re-runs buildImportPreview after a deselect or a manual mapping, and the commit action re-runs validatePlan against
// fresh data. File reading lives in client-id-import-read.ts (server-only).
import { normalizeClientName } from '@/lib/website-leads/client-match'
import { nameSimilarity } from '@/lib/detachments/similar-names'
import { parseClientNumber, normalizeGroupName } from './client-identity'
import { UUID_RE } from '@/lib/uuid'

export const IMPORT_MAX_ROWS = 1000

export type GridCell = string | number | null | { formulaWithoutValue: true }
// rowNumbers[i] = 1-based sheet row of rows[i]
export type Grid = {
  sheets: string[]; sheet: string; headerRowIndex: number; headers: string[]; rows: GridCell[][]; rowNumbers: number[]
}
export type ColumnMapping = { name: number | null; clientNumber: number | null; group: number | null }
export type ParsedRow = { rowNumber: number; name: string; clientNumber: number | null; group: string | null; error: string | null }
export type ClientLite = { id: string; name: string; client_number: number | null; client_group_id: string | null }
export type GroupLite = { id: string; name: string }
export type GroupTarget = { kind: 'existing'; id: string; name: string } | { kind: 'new'; name: string }
export type PlanRow = {
  clientId: string; expectNumber: number | null; expectGroupId: string | null; newNumber: number | null; group: GroupTarget | null
}
export type PreviewStatus = 'update' | 'up-to-date' | 'unmatched' | 'ambiguous' | 'conflict' | 'error' | 'merged'
export type Suggestion = { clientId: string; name: string; score: number }
export type PreviewRow = {
  rowNumber: number; fileName: string; fileNumber: number | null; fileGroup: string | null
  status: PreviewStatus; reason: string | null
  clientId: string | null; clientName: string | null
  currentNumber: number | null; currentGroupName: string | null
  newNumber: number | null; group: GroupTarget | null
  overwrite: boolean; included: boolean; suggestions: Suggestion[]
}
export type PreviewDecisions = { mapped: Record<number, string>; include: Record<number, boolean> }
export type ImportPreview = {
  rows: PreviewRow[]; plan: PlanRow[]
  counts: {
    update: number; upToDate: number; unmatched: number; ambiguous: number; conflict: number; error: number; merged: number
    ignoredBlank: number; skipped: number
  }
  newGroups: { name: string; companies: number }[]
}

const NAME_KEYS = ['companyname', 'clientname', 'company', 'client', 'customer', 'customername', 'name']
const NUMBER_KEYS = ['clientid', 'clientno', 'clientnumber', 'clientcode', 'customerid', 'customerno', 'custid']
const BARE_NUMBER_KEYS = ['id', 'code', 'no']
const GROUP_KEYS = ['group', 'clientgroup', 'groupname', 'companygroup', 'parentcompany', 'parent']
const key = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '')

type Mode = 'exact' | 'substring'

/** Candidates are ranked; exact beats substring. The first candidate with any hit decides: one hit wins, several are a tie. */
function scan(headers: string[], candidates: string[], taken: Set<number>, modes: Mode[]): number[] | null {
  const keys = headers.map(key)
  for (const mode of modes) {
    for (const c of candidates) {
      const hits = keys.flatMap((k, i) => (!taken.has(i) && k && (mode === 'exact' ? k === c : k.includes(c)) ? [i] : []))
      if (hits.length > 0) return hits
    }
  }
  return null
}
const only = (hits: number[] | null): number | null => (hits?.length === 1 ? hits[0] : null)
const anyMatch = (headers: string[], candidates: string[]) =>
  headers.map(key).some((k) => k && candidates.some((c) => k === c || k.includes(c)))

export function suggestMapping(headers: string[]): ColumnMapping {
  const taken = new Set<number>()
  // A bare id/code/no column (the WHOLE header, spec 5.2: "Phone" and "Postal Code" are not Client IDs) is used only when
  // NO header looks like a client/customer number (a tie there stays unmapped).
  const clientNumber = anyMatch(headers, NUMBER_KEYS)
    ? only(scan(headers, NUMBER_KEYS, taken, ['exact', 'substring']))
    : only(scan(headers, BARE_NUMBER_KEYS, taken, ['exact']))
  if (clientNumber != null) taken.add(clientNumber)
  // A real name header ("Client Name", "Name"...) is picked before Group so "Group Name"/"Parent Company" never take it;
  // a substring name hit is only considered after Group has claimed its column.
  const exactName = scan(headers, NAME_KEYS, taken, ['exact'])
  let name = only(exactName)
  if (name != null) taken.add(name)
  const group = only(scan(headers, GROUP_KEYS, taken, ['exact', 'substring']))
  if (group != null) taken.add(group)
  if (!exactName) name = only(scan(headers, NAME_KEYS, taken, ['substring']))
  return { name, clientNumber, group }
}

const cellText = (c: GridCell): string => (c == null || typeof c === 'object' ? '' : String(c))
const isFormulaMissing = (c: GridCell): boolean => typeof c === 'object' && c !== null && 'formulaWithoutValue' in c
const FORMULA_ERROR = 'formula not calculated - open and re-save the file in Excel'

export function parseRows(grid: Grid, mapping: ColumnMapping): { rows: ParsedRow[]; ignoredBlank: number; headerRowIndex: number } {
  const rows: ParsedRow[] = []
  let ignoredBlank = 0
  grid.rows.forEach((cells, i) => {
    const rowNumber = grid.rowNumbers[i]   // 1-based sheet row, so the preview can say "row 14" and mean the file's row 14
    const rawName = mapping.name == null ? null : cells[mapping.name] ?? null
    const name = cellText(rawName).trim().replace(/\s+/g, ' ')
    // A name cell holding an uncalculated formula is NOT blank (spec 3.4): surface it, never silently drop the row.
    if (isFormulaMissing(rawName)) { rows.push({ rowNumber, name: '', clientNumber: null, group: null, error: FORMULA_ERROR }); return }
    if (!name) { ignoredBlank++; return }
    const rawNum = mapping.clientNumber == null ? null : cells[mapping.clientNumber] ?? null
    const rawGroup = mapping.group == null ? null : cells[mapping.group] ?? null
    let error: string | null = null
    let clientNumber: number | null = null
    if (isFormulaMissing(rawNum) || isFormulaMissing(rawGroup)) {
      error = FORMULA_ERROR
    } else {
      const parsed = parseClientNumber(rawNum)
      if (parsed.ok) clientNumber = parsed.value
      else error = 'Client ID not a whole number > 0'
    }
    let group = error ? null : normalizeGroupName(cellText(rawGroup)) || null
    // Same 1-120 rule the commit enforces (validatePlanShape, the table CHECK): flag the ROW here, so one bad cell
    // never sinks the whole batch at commit.
    if (group && group.length > 120) { error = 'Group name longer than 120 characters'; group = null; clientNumber = null }
    rows.push({ rowNumber, name, clientNumber, group, error })
  })
  return { rows, ignoredBlank, headerRowIndex: grid.headerRowIndex }
}

/** `normalized` (parallel to `clients`) lets a caller with many rows normalise the client names once. */
export function suggestClients(
  name: string, clients: ClientLite[], normalized: string[] = clients.map((c) => normalizeClientName(c.name)),
): Suggestion[] {
  const target = normalizeClientName(name)
  if (!target) return []
  return clients
    .map((c, i) => ({ clientId: c.id, name: c.name, score: nameSimilarity(target, normalized[i]) }))
    .filter((s) => s.score >= 0.5)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, 3)
}

/** Final-state uniqueness over ALL companies (spec §5.4 rules 2-3). Returns clientId -> reason for conflicting rows. */
export function findPlanConflicts(plan: PlanRow[], clients: ClientLite[]): Map<string, string> {
  const out = new Map<string, string>()
  const byId = new Map(clients.map((c) => [c.id, c]))
  const planned = new Map(plan.map((p) => [p.clientId, p]))
  // rule 2: two plan rows asking for the same number
  const asked = new Map<number, string[]>()
  for (const p of plan) if (p.newNumber != null) asked.set(p.newNumber, [...(asked.get(p.newNumber) ?? []), p.clientId])
  for (const [n, ids] of asked) if (ids.length > 1) for (const id of ids) out.set(id, `Client ID ${n} appears more than once in this import`)
  // rule 3: final(C) = newNumber ?? current for planned companies, current for everyone else
  const holders = new Map<number, string[]>()
  for (const c of clients) {
    const p = planned.get(c.id)
    const final = p?.newNumber ?? c.client_number
    if (final != null) holders.set(final, [...(holders.get(final) ?? []), c.id])
  }
  for (const [n, ids] of holders) {
    if (ids.length < 2) continue
    for (const id of ids) {
      const p = planned.get(id)
      if (p?.newNumber !== n || out.has(id)) continue          // only the row(s) whose replacement caused it
      const other = ids.find((x) => x !== id)
      out.set(id, `Client ID ${n} is already used by ${byId.get(other!)?.name ?? 'another company'}`)
    }
  }
  return out
}

export function buildImportPreview(input: {
  rows: ParsedRow[]; ignoredBlank: number; clients: ClientLite[]; groups: GroupLite[]; decisions?: PreviewDecisions
}): ImportPreview {
  const { clients, groups } = input
  const decisions = input.decisions ?? { mapped: {}, include: {} }
  const byId = new Map(clients.map((c) => [c.id, c]))
  const clientNorms = clients.map((c) => normalizeClientName(c.name))
  // Never register '' (a name like "N/A" or "Inc." normalises to nothing): it would match every other such company.
  const byNorm = new Map<string, ClientLite[]>()
  clients.forEach((c, i) => {
    const k = clientNorms[i]
    if (k) byNorm.set(k, [...(byNorm.get(k) ?? []), c])
  })
  const groupByLower = new Map(groups.map((g) => [g.name.toLowerCase(), g]))
  const groupName = (id: string | null) => (id ? groups.find((g) => g.id === id)?.name ?? null : null)

  const rows: PreviewRow[] = input.rows.map((r) => ({
    rowNumber: r.rowNumber, fileName: r.name, fileNumber: r.clientNumber, fileGroup: r.group,
    status: 'error', reason: r.error, clientId: null, clientName: null, currentNumber: null, currentGroupName: null,
    newNumber: null, group: null, overwrite: false, included: false, suggestions: [],
  }))

  // 1. match
  for (const [i, r] of input.rows.entries()) {
    const row = rows[i]
    if (r.error) continue
    const manual = decisions.mapped[r.rowNumber]
    const normName = normalizeClientName(r.name)
    const hits = manual ? [byId.get(manual)].filter((x): x is ClientLite => !!x) : (normName ? byNorm.get(normName) : undefined) ?? []
    if (hits.length === 0) {
      row.status = 'unmatched'
      row.suggestions = suggestClients(r.name, clients, clientNorms)
      continue
    }
    if (hits.length > 1) {
      row.status = 'ambiguous'
      row.reason = 'Matches more than one company. Pick one.'
      row.suggestions = hits.map((c) => ({ clientId: c.id, name: c.name, score: 1 }))
      continue
    }
    const c = hits[0]
    Object.assign(row, {
      status: 'update', clientId: c.id, clientName: c.name, currentNumber: c.client_number,
      currentGroupName: groupName(c.client_group_id),
    })
  }

  // 2. the same company twice: identical rows merge, different rows hold both back
  const byClient = new Map<string, number[]>()
  rows.forEach((row, i) => { if (row.status === 'update') byClient.set(row.clientId!, [...(byClient.get(row.clientId!) ?? []), i]) })
  for (const idxs of byClient.values()) {
    if (idxs.length < 2) continue
    const sig = (i: number) => `${input.rows[i].clientNumber ?? ''}|${(input.rows[i].group ?? '').toLowerCase()}`
    if (idxs.every((i) => sig(i) === sig(idxs[0]))) {
      for (const i of idxs.slice(1)) Object.assign(rows[i], { status: 'merged', reason: `Same as row ${rows[idxs[0]].rowNumber}` })
    } else {
      for (const i of idxs) Object.assign(rows[i], { status: 'conflict', reason: 'This company appears more than once with different values' })
    }
  }

  // 3. compute the change, the overwrite flag and the default tick
  for (const [i, row] of rows.entries()) {
    if (row.status !== 'update') continue
    const r = input.rows[i]
    const c = byId.get(row.clientId!)!
    const newNumber = r.clientNumber != null && r.clientNumber !== c.client_number ? r.clientNumber : null
    let group: GroupTarget | null = null
    if (r.group) {
      const existing = groupByLower.get(r.group.toLowerCase())
      if (existing && existing.id !== c.client_group_id) group = { kind: 'existing', id: existing.id, name: existing.name }
      else if (!existing) group = { kind: 'new', name: r.group }
    }
    if (newNumber == null && group == null) { row.status = 'up-to-date'; continue }
    row.newNumber = newNumber
    row.group = group
    row.overwrite = (newNumber != null && c.client_number != null) || (group != null && c.client_group_id != null)
    row.included = decisions.include[row.rowNumber] ?? !row.overwrite
  }

  // 4. (a) a Client ID used by two rows of the file holds back every row sharing it
  const fileNumbers = new Map<number, number[]>()
  rows.forEach((row, i) => {
    const n = input.rows[i].clientNumber
    if (n != null && !input.rows[i].error && row.status !== 'merged') fileNumbers.set(n, [...(fileNumbers.get(n) ?? []), i])
  })
  for (const [n, idxs] of fileNumbers) {
    if (idxs.length < 2) continue
    for (const i of idxs) {
      if (rows[i].status !== 'update' && rows[i].status !== 'up-to-date') continue
      Object.assign(rows[i], { status: 'conflict', reason: `Client ID ${n} appears more than once in the file`, included: false })
    }
  }

  // 5. fixed point over the plan (spec §5.4 rule 4): exclusions cascade
  for (;;) {
    const plan = rows.filter((r) => r.status === 'update' && r.included).map(toPlanRow(byId))
    const conflicts = findPlanConflicts(plan, clients)
    if (conflicts.size === 0) break
    for (const row of rows) {
      if (row.status === 'update' && row.included && conflicts.has(row.clientId!)) {
        Object.assign(row, { status: 'conflict', reason: conflicts.get(row.clientId!), included: false })
      }
    }
  }

  const plan = rows.filter((r) => r.status === 'update' && r.included).map(toPlanRow(byId))
  const newGroupCounts = new Map<string, { name: string; companies: number }>()
  for (const p of plan) if (p.group?.kind === 'new') {
    const k = p.group.name.toLowerCase()
    const cur = newGroupCounts.get(k) ?? { name: p.group.name, companies: 0 }
    cur.companies++
    newGroupCounts.set(k, cur)
  }
  const count = (s: PreviewStatus) => rows.filter((r) => r.status === s).length
  return {
    rows, plan,
    counts: {
      update: plan.length, upToDate: count('up-to-date'), unmatched: count('unmatched'), ambiguous: count('ambiguous'),
      conflict: count('conflict'), error: count('error'), merged: count('merged'), ignoredBlank: input.ignoredBlank,
      skipped: rows.filter((r) => r.status === 'update' && !r.included).length
        + count('unmatched') + count('ambiguous') + count('conflict') + count('error'),
    },
    newGroups: [...newGroupCounts.values()],
  }
}

const toPlanRow = (byId: Map<string, ClientLite>) => (r: PreviewRow): PlanRow => {
  const c = byId.get(r.clientId!)!
  return { clientId: c.id, expectNumber: c.client_number, expectGroupId: c.client_group_id, newNumber: r.newNumber, group: r.group }
}

export function validatePlan(plan: PlanRow[], clients: ClientLite[], groups: GroupLite[]):
  { ok: true } | { ok: false; kind: 'shape' | 'stale' | 'conflict' } {
  const byId = new Map(clients.map((c) => [c.id, c]))
  if (new Set(plan.map((p) => p.clientId)).size !== plan.length) return { ok: false, kind: 'shape' }
  for (const p of plan) {
    const c = byId.get(p.clientId)
    if (!c || c.client_number !== p.expectNumber || c.client_group_id !== p.expectGroupId) return { ok: false, kind: 'stale' }
    const group = p.group   // a local, so the narrowing survives into the callbacks
    if (group?.kind === 'existing' && !groups.some((g) => g.id === group.id && g.name === group.name)) return { ok: false, kind: 'stale' }
    if (group?.kind === 'new' && groups.some((g) => g.name.toLowerCase() === group.name.toLowerCase())) return { ok: false, kind: 'stale' }
  }
  return findPlanConflicts(plan, clients).size > 0 ? { ok: false, kind: 'conflict' } : { ok: true }
}

export function validatePlanShape(input: unknown): { ok: true; plan: PlanRow[] } | { ok: false } {
  const rows = (input as { rows?: unknown })?.rows
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > IMPORT_MAX_ROWS) return { ok: false }
  const plan: PlanRow[] = []
  const seen = new Set<string>()
  const intOrNull = (v: unknown) => v === null || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 2147483647)
  const uuidOrNull = (v: unknown) => v === null || (typeof v === 'string' && UUID_RE.test(v))
  for (const r of rows as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object' || typeof r.clientId !== 'string' || !UUID_RE.test(r.clientId)) return { ok: false }
    // Lower-cased so the same uuid in two cases is a duplicate here (and matches the DB's ids in validatePlan), not an RPC error.
    const clientId = r.clientId.toLowerCase()
    if (seen.has(clientId)) return { ok: false }
    if (!intOrNull(r.expectNumber) || !intOrNull(r.newNumber) || !uuidOrNull(r.expectGroupId)) return { ok: false }
    let group: GroupTarget | null = null
    const g = r.group as Record<string, unknown> | null
    if (g != null) {
      if (g.kind === 'existing' && typeof g.id === 'string' && UUID_RE.test(g.id) && typeof g.name === 'string') {
        group = { kind: 'existing', id: g.id.toLowerCase(), name: g.name }
      }
      else if (g.kind === 'new' && typeof g.name === 'string') {
        const name = normalizeGroupName(g.name)
        if (name.length < 1 || name.length > 120) return { ok: false }
        group = { kind: 'new', name }
      } else return { ok: false }
    }
    if (r.newNumber === null && group === null) return { ok: false }
    seen.add(clientId)
    plan.push({
      clientId, expectNumber: r.expectNumber as number | null, expectGroupId: (r.expectGroupId as string | null)?.toLowerCase() ?? null,
      newNumber: r.newNumber as number | null, group,
    })
  }
  return { ok: true, plan }
}

export function toRpcRows(plan: PlanRow[]) {
  return plan.map((p) => ({
    client_id: p.clientId, expect_number: p.expectNumber, expect_group_id: p.expectGroupId, new_number: p.newNumber, group: p.group,
  }))
}
