import { OPTION_LISTS, type OptionListKey } from './registry'
import type { OptionListPerms } from './types'

// Pure: the sections a list's permissions depend on, and what a set of per-section
// edit verdicts means for it. Shared by actions.ts (authorises) and permissions.ts
// (renders). Neither gate lives here: each of those files calls
// requireAdminSectionEdit itself, so lint:authz still sees the gate beside the action.

/** Every section that can matter to the list (its add-sections plus its manage-sections). */
export function optionListSections(listKey: OptionListKey): string[] {
  const cfg = OPTION_LISTS[listKey]
  return Array.from(new Set([...cfg.addSections, ...cfg.manageSections]))
}

/**
 * ADD needs edit on ANY of the list's add-sections; MANAGE (rename / merge /
 * delete) needs edit on ALL of its manage-sections, because a city rename
 * rewrites records in each of them.
 */
export function computeOptionListPerms(listKey: OptionListKey, canEdit: (section: string) => boolean): OptionListPerms {
  const cfg = OPTION_LISTS[listKey]
  return {
    canAdd: cfg.addSections.some(canEdit),
    canManage: cfg.manageSections.every(canEdit),
  }
}
