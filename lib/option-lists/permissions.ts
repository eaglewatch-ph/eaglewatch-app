import 'server-only'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { isActiveAccount } from './active'
import { OPTION_LISTS, type OptionListKey } from './registry'
import { computeOptionListPerms, optionListSections } from './perms-core'
import type { OptionListPerms } from './types'

const NONE: OptionListPerms = { canAdd: false, canManage: false }

/** What the CURRENT user may do with a list — for rendering, never for authorising. */
export async function optionListPermissions(listKey: OptionListKey): Promise<OptionListPerms> {
  if (!(await isActiveAccount())) return NONE
  const cfg = OPTION_LISTS[listKey]
  const results = new Map(await Promise.all(optionListSections(listKey).map(async (s) => [s, (await requireAdminSectionEdit(s, cfg.nounPlural)).ok] as const)))
  return computeOptionListPerms(listKey, (s) => results.get(s) === true)
}
