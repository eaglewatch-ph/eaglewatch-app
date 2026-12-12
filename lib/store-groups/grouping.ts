import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { formatGroupLabel } from './label'
import { saLabelFor } from './sa-label'
import type { GroupRef, StoreGroupSnapshot } from './types'

export type ManpowerBucket<T> =
  | { kind: 'group'; ref: GroupRef; branches: T[] }
  | { kind: 'hidden'; ref: GroupRef }
  | { kind: 'ungrouped'; branches: T[] }

export type ManpowerSa<T> = {
  saKey: string
  saLabel: string
  buckets: ManpowerBucket<T>[]
  /** Own-SA move targets (spec D2): every numbered group of this SA, hidden ones included. */
  targets: GroupRef[]
}

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
// Never subtract: Infinity - Infinity is NaN, and a NaN comparator silently scrambles a sort.
const cmpNum = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1)

export function groupRefFor(snapshot: StoreGroupSnapshot, storeGroup: number, saKey?: string): GroupRef {
  const memberIds = snapshot.membersByGroup.get(storeGroup) ?? []
  const pointer = snapshot.relieverByGroup.get(storeGroup) ?? null
  // The anchor is a member of THIS SA when it has one: in the deploy window a number can be shared by two SAs,
  // and the RPC's same-SA check compares the anchor's SA with the mover's. memberIds stays the FULL set (every
  // SA's active members of the number), because that is what the RPC's stale-page check compares against.
  const anchorId = (saKey ? memberIds.find((id) => snapshot.saKeyById.get(id) === saKey) : undefined) ?? memberIds[0] ?? ''
  return {
    storeGroup,
    name: snapshot.nameByGroup.get(storeGroup) ?? null,
    anchorId,
    memberIds,
    members: memberIds.map((id) => ({ id, name: snapshot.nameById.get(id) ?? id })),
    // A pointer is honoured only while its branch is still a member (it may be stale
    // on a non-enabled client, where no renumber cleans it up).
    relieverId: pointer && memberIds.includes(pointer) ? pointer : null,
  }
}

export function groupForManpower<T extends { id: string; name: string }>(
  visible: readonly T[],
  snapshot: StoreGroupSnapshot,
  saNameById: ReadonlyMap<string, string>,
  unassignedLabel: string,
  opts: { includeHidden?: boolean } = {},
): ManpowerSa<T>[] {
  const includeHidden = opts.includeHidden ?? true
  type Acc = { numbers: Set<number>; byGroup: Map<number, T[]>; ungrouped: T[] }
  const acc = new Map<string, Acc>()
  const get = (key: string): Acc => {
    let a = acc.get(key)
    if (!a) { a = { numbers: new Set(), byGroup: new Map(), ungrouped: [] }; acc.set(key, a) }
    return a
  }

  // 1. Every numbered group of every SA, from the snapshot (hidden branches included).
  for (const sb of snapshot.branches) {
    if (sb.storeGroup != null && ACTIVE.has(sb.status)) get(sb.saKey).numbers.add(sb.storeGroup)
  }
  // 2. The branches this page actually draws.
  for (const v of [...visible].sort((x, y) => x.name.localeCompare(y.name))) {
    const key = snapshot.saKeyById.get(v.id) ?? 'unassigned'
    const status = snapshot.statusById.get(v.id)
    const g = status && ACTIVE.has(status) ? (snapshot.groupById.get(v.id) ?? null) : null
    const a = get(key)
    if (g == null) { a.ungrouped.push(v); continue }
    a.numbers.add(g)
    const list = a.byGroup.get(g) ?? []
    list.push(v)
    a.byGroup.set(g, list)
  }

  const sas = [...acc.entries()].map(([saKey, a]) => {
    const numbers = [...a.numbers].sort((x, y) => x - y)
    const targets = numbers.map((n) => groupRefFor(snapshot, n, saKey))
    const buckets: ManpowerBucket<T>[] = []
    for (const ref of targets) {
      const found = a.byGroup.get(ref.storeGroup)
      if (found?.length) {
        // The reliever-pointer branch goes first: the pages render slot 5 on branches[0].
        const branches = ref.relieverId && found.some((x) => x.id === ref.relieverId)
          ? [...found.filter((x) => x.id === ref.relieverId), ...found.filter((x) => x.id !== ref.relieverId)]
          : found
        buckets.push({ kind: 'group', ref, branches })
      } else if (includeHidden) buckets.push({ kind: 'hidden', ref })
    }
    if (a.ungrouped.length) buckets.push({ kind: 'ungrouped', branches: a.ungrouped })
    return {
      saKey,
      saLabel: saLabelFor(saKey, snapshot.rawLabelBySaKey, saNameById, unassignedLabel),
      buckets,
      targets,
      minGroup: numbers.length ? numbers[0] : Number.POSITIVE_INFINITY,
    }
  }).filter((s) => s.buckets.length > 0)

  sas.sort((x, y) =>
    Number(x.saKey === 'unassigned') - Number(y.saKey === 'unassigned')
    || cmpNum(x.minGroup, y.minGroup)
    || x.saLabel.localeCompare(y.saLabel)
    || (x.saKey < y.saKey ? -1 : x.saKey > y.saKey ? 1 : 0))

  return sas.map(({ saKey, saLabel, buckets, targets }) => ({ saKey, saLabel, buckets, targets }))
}

/** The branch that carries each displayed bucket's reliever (slot 5): the pointer branch, else
 *  first by name. Ungrouped keeps its reliever and its place in the vacant count (D1); slim rows have none.
 *  No production caller any more (the pages count through summarizeGroups); kept as the reference the
 *  summary tests compare vacantRelievers against. */
export function relieverCarriers<T>(sas: ManpowerSa<T>[]): T[] {
  return sas.flatMap((sa) => sa.buckets.flatMap((bk) => (bk.kind === 'hidden' ? [] : [bk.branches[0]])))
}

/** Which SA's header owns the DOM id for each group number: the FIRST SA (display order) holding it as a
 *  group or hidden bucket - the same SA whose chip the strip links to. In the deploy window one number can
 *  render under two SAs; ids must stay unique, so only the owner's header carries one. */
export function groupAnchorOwners<T>(sas: ManpowerSa<T>[]): Map<number, string> {
  const owners = new Map<number, string>()
  for (const sa of sas) {
    for (const bk of sa.buckets) {
      if (bk.kind !== 'ungrouped' && !owners.has(bk.ref.storeGroup)) owners.set(bk.ref.storeGroup, sa.saKey)
    }
  }
  return owners
}

/** The id to put on this SA's header for group n, or undefined when another SA's header owns it. */
export function groupAnchorId(owners: Map<number, string>, saKey: string, storeGroup: number, suffix: '' | '-m'): string | undefined {
  return owners.get(storeGroup) === saKey ? `group-${storeGroup}${suffix}` : undefined
}

export type GroupsSummary = {
  groups: number
  unnamed: number
  hiddenGroups: number
  /** Same count the page's "Total Lacking" uses (every carrier, Ungrouped included). */
  vacantRelievers: number
  chips: Array<{ storeGroup: number; label: string; saKey: string; saLabel: string; named: boolean; vacant: boolean; hidden: boolean }>
}

/** The Groups strip at the top of Manpower (extra E5). */
export function summarizeGroups<T>(sas: ManpowerSa<T>[], isVacant: (carrier: T) => boolean): GroupsSummary {
  const byGroup = new Map<number, GroupsSummary['chips'][number]>()
  let vacantRelievers = 0
  for (const sa of sas) {
    for (const bk of sa.buckets) {
      const vacant = bk.kind !== 'hidden' && isVacant(bk.branches[0])
      if (vacant) vacantRelievers += 1
      if (bk.kind === 'ungrouped') continue
      const hidden = bk.kind === 'hidden'
      const chip = byGroup.get(bk.ref.storeGroup)
      if (chip) {
        // Deploy window: a number shared by two SAs is one chip. It is vacant if ANY SA's bucket is (so it
        // agrees with vacantRelievers) and hidden only if EVERY SA's bucket is; saLabel stays the first SA's.
        chip.vacant = chip.vacant || vacant
        chip.hidden = chip.hidden && hidden
        continue
      }
      byGroup.set(bk.ref.storeGroup, {
        storeGroup: bk.ref.storeGroup,
        label: formatGroupLabel(bk.ref.storeGroup, bk.ref.name),
        // The first SA in display order: the same SA groupAnchorOwners picks, so the chip's saKey is the
        // SA whose (collapsible) section holds the header the chip jumps to.
        saKey: sa.saKey,
        saLabel: sa.saLabel,
        named: !!bk.ref.name?.trim(),
        vacant,
        hidden,
      })
    }
  }
  const chips = [...byGroup.values()].sort((x, y) => x.storeGroup - y.storeGroup)
  return {
    groups: chips.length,
    unnamed: chips.filter((c) => !c.named).length,
    hiddenGroups: chips.filter((c) => c.hidden).length,
    vacantRelievers,
    chips,
  }
}
