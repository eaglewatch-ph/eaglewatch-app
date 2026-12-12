// lib/cmdk/types.ts

import type { NavIconKey } from '@/lib/nav/admin-nav'

export type PaletteItemKind = 'employee' | 'detachment' | 'client' | 'page' | 'command'

export type PaletteItem = {
  id: string
  label: string
  meta?: string
  href?: string
  kind: PaletteItemKind
}

/**
 * What Recents persists. Pages and commands are stored as references only —
 * label/href/action are resolved from the current registry at read time.
 * People/site hits keep their label/href (admin-only).
 */
export type RecentRef =
  | { kind: 'page' | 'command'; id: string; timestamp: number }
  | { kind: 'employee' | 'detachment' | 'client'; id: string; label: string; meta?: string; href: string; timestamp: number }

export type RecentItem = PaletteItem & { timestamp: number }

export type PaletteCommand = {
  id: string
  label: string
  // The section the command "belongs to" — used to look up the section key
  // via the destination href (sectionKeyForPath). When `href` is set, that's
  // the navigation target. Commands carry NO callback: a client-side action is
  // bound by id from useCommandActions() when the command is picked.
  href?: string
  // 'write' commands gate on canEditSection; 'jump' on canSeeSectionLink (canViewSection plus the admin + sa-role reports-sa exception).
  // 'universal' commands are always available (no gate).
  kind: 'write' | 'jump' | 'universal' | 'account'
}

export type PalettePage = {
  label: string
  href: string
  // Computed by sectionKeyForPath(href) at registration time.
  sectionKey: string | null
  // The sidebar group (or section heading) the page lives under — shown
  // beside the result and searchable.
  group?: string
  // Extra lowercase search terms (an old name, an abbreviation).
  keywords?: string[]
  // Mirrors the sidebar's isSuperAdmin-only items.
  superAdminOnly?: boolean
  // Hidden while the Arrival Sound-Off kill-switch is off.
  requiresArrival?: boolean
  // Only for a viewer holding the guard role: never listed in the admin palette.
  guardOnly?: boolean
  // Hidden while the Guard Guide switch is off (admin tier excepted).
  requiresGuide?: boolean
  /** The sidebar icon (favourites reuse it). */
  icon?: NavIconKey
}
