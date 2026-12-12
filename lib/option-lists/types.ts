// Shared by the ManagedCombobox (client) and the option-list server actions.
/**
 * `locked`: selectable and a merge target, but no rename/delete (NCT system labels).
 * `sortOrder`: the admin-chosen position, for a list whose host passes a `sortItems` comparator that uses it (NCT labels).
 */
export type ManagedOption = { id: string; label: string; count?: number; locked?: boolean; sortOrder?: number }

export type ManagedResult<T extends object = object> = ({ ok: true } & T) | { ok: false; error: string }

/** `viaAlias`: the typed text was an old spelling; `option` is the entry it was renamed/merged into. */
export type CreateOutcome = { option: ManagedOption; created: boolean; viaAlias: boolean }
/** `changeId`: the option_list_changes row this wrote (null for a no-op rename): what Undo undoes. */
export type RenameOutcome = { option: ManagedOption; merged: boolean; from: string; affected: number; changeId: number | null }
export type DeleteOutcome = { deleted: true; changeId: number | null } | { deleted: false; usage: number }
export type OptionListPerms = { canAdd: boolean; canManage: boolean }

/**
 * What an undo did. `optionId` is the entry renamed / merged INTO / deleted; `sourceId` the merged-away
 * entry it re-created. `restoredIds[table]` lists the records put back, so a form editing one of them
 * can follow (Task 4c); `skipped` counts records edited since, which were left alone.
 */
export type UndoOutcome = {
  action: 'rename' | 'merge' | 'delete'
  fromLabel: string
  toLabel: string | null
  optionId: string | null
  sourceId: string | null
  restored: number
  skipped: number
  restoredIds: Record<string, string[]>
}

/** One line of the Recent changes dialog. `blockedBy`: the newer change to undo first. */
export type ChangeRow = {
  id: number
  action: 'rename' | 'merge' | 'delete' | 'undo'
  fromLabel: string
  toLabel: string | null
  actorName: string | null
  totalAffected: number
  createdAt: string
  undoneAt: string | null
  undoneByName: string | null
  undoOf: number | null
  blockedBy: number | null
}
