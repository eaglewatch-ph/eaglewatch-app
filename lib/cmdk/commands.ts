// lib/cmdk/commands.ts
//
// Command registry for the admin Cmd-K palette. Each command has a kind:
//   - 'write' — gated by canEditSection(access, sectionKey)
//   - 'jump'  — gated by canSeeSectionLink(access, sectionKey) (canViewSection + the reports-sa sa-role exception)
//   - 'universal' — always available
//   - 'account' — always available (sign-out, etc.)

import {
  canEditSection,
  type AdminAccess,
} from '@/lib/admin-rbac/access'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { sectionKeyForPath } from '@/lib/admin-rbac/sections'
import type { PaletteCommand } from './types'

export const ADMIN_COMMANDS: ReadonlyArray<PaletteCommand> = [
  // Write commands → navigate to the create entry point. Gated by canEditSection.
  { id: 'gm.file', label: 'File guard movement', kind: 'write',
    href: '/dashboard/admin/deployment/guard-movement' },
  { id: 'gr.new', label: 'New guard request', kind: 'write',
    href: '/dashboard/admin/deployment/guard-request' },
  { id: 'emp.new', label: 'New employee', kind: 'write',
    href: '/dashboard/admin/human-resources/employees/new' },
  { id: 'det.new', label: 'New detachment', kind: 'write',
    href: '/dashboard/admin/clients/detachments/new' },

  // Jump commands → gated by canSeeSectionLink.
  { id: 'dmc.today', label: 'Open Manpower Deviation', kind: 'jump',
    href: '/dashboard/admin/deployment/manpower-deviation' },
  { id: 'dar.today', label: 'Open DAR monitoring', kind: 'jump',
    href: '/dashboard/admin/manhour/dar' },
  { id: 'roster.build', label: 'Open Roster Builder', kind: 'jump',
    href: '/dashboard/admin/deployment/roster-builder' },

  // Universal + account → never gated.
  { id: 'notif.inbox', label: 'Open notifications', kind: 'universal',
    href: '/dashboard/notifications' },
  { id: 'help.shortcuts', label: 'Keyboard shortcuts', kind: 'universal' },
  { id: 'nav.collapse-all', label: 'Collapse all sidebar groups', kind: 'universal' },
  { id: 'nav.expand-all', label: 'Expand all sidebar groups', kind: 'universal' },
  { id: 'fav.add-page', label: 'Add this page to favourites', kind: 'universal' },
  { id: 'fav.remove-page', label: 'Remove this page from favourites', kind: 'universal' },
  { id: 'auth.sign-out', label: 'Sign out', kind: 'account' },
]

// Filter the registry by the current access (returns commands the user can
// actually invoke). Pure — no DB access.
export function filterCommandsByAccess(
  access: AdminAccess | null,
  commands: ReadonlyArray<PaletteCommand>,
): PaletteCommand[] {
  return commands.filter((c) => {
    if (c.kind === 'universal' || c.kind === 'account') return true
    if (!c.href) return false
    const sectionKey = sectionKeyForPath(c.href)
    if (!sectionKey) return true  // No section = not gated
    if (c.kind === 'write') return canEditSection(access, sectionKey)
    if (c.kind === 'jump')  return canSeeSectionLink(access, sectionKey)
    return true
  })
}
