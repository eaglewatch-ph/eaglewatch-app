/** A store group as a page rendered it. Crosses the server→client boundary — plain data only. */
export type GroupRef = {
  storeGroup: number
  name: string | null
  /** A member branch the RPC re-finds the group by: numbers move, branch ids do not (spec §6). */
  anchorId: string
  /** The group's FULL active membership from the snapshot, hidden and out-of-scope branches
   *  included (plan clarification 1). Sorted. */
  memberIds: string[]
  /** Same members with names, same order (the reliever picker lists them — extra E4). */
  members: Array<{ id: string; name: string }>
  /** Branch carrying this group's reliever, if set AND still a member; null = first branch by name. */
  relieverId: string | null
}

/** What MoveToGroupButton reads of an own-SA move target: the pill label (storeGroup, name) and the move request
 *  (anchorId, memberIds). A target that is also a drawn group is the SAME object as that group's GroupRef (the RSC payload
 *  writes it once, by identity); only undrawn targets are slimmed of members / relieverId. The saving relies on this
 *  payload never taking a JSON round trip, which would duplicate every drawn group's members. */
export type MoveTarget = Pick<GroupRef, 'storeGroup' | 'name' | 'anchorId' | 'memberIds'>

export type StoreGroupBranch = {
  id: string
  name: string
  storeGroup: number | null
  status: string
  saKey: string
  saNameRaw: string | null
}

export type StoreGroupSnapshot = {
  branches: StoreGroupBranch[]
  groupById: Map<string, number | null>
  statusById: Map<string, string>
  saKeyById: Map<string, string>
  nameById: Map<string, string>
  rawLabelBySaKey: Map<string, string>
  nameByGroup: Map<number, string>
  relieverByGroup: Map<number, string>
  /** ACTIVE members only, sorted — the same set SQL store_group_members() returns. */
  membersByGroup: Map<number, string[]>
}

export type MoveMode = 'join' | 'new' | 'remove'
/** prev* = the label the user saw before the change (extra E3: before → after in the audit). */
export type GroupWriteData = { storeGroup: number | null; name: string | null; prevStoreGroup: number | null; prevName: string | null }
export type GroupWriteResult = { ok: true; data: GroupWriteData } | { error: string }
export type RelieverWriteData = { storeGroup: number; relieverId: string | null; prevRelieverId: string | null }
export type RelieverWriteResult = { ok: true; data: RelieverWriteData } | { error: string }
