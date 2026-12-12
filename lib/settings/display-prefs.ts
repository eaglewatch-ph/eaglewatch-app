// lib/settings/display-prefs.ts
// Client-safe: no server-only imports. Shared by the Settings Display form,
// the save action (validation), and the DisplayPrefsProvider.

export const TABLE_DENSITIES = ['comfortable', 'compact'] as const
export type TableDensity = (typeof TABLE_DENSITIES)[number]

export const THEMES = ['system', 'light', 'dark'] as const
export type Theme = (typeof THEMES)[number]

export type DisplayPrefs = {
  defaultLandingPath: string | null
  tableDensity: TableDensity
  theme: Theme
  /** Sidebar groups the person keeps open (lib/settings/nav-open-groups.ts); null = never customised. */
  navOpenGroups: string[] | null
  /** Bare-key shortcuts (j k a / [ ] ? …) are live. Off = character keys do nothing (WCAG 2.1.4); arrows, Enter, Esc and chords still work. */
  singleKeyShortcuts: boolean
  /** Favourite pages, in the person's order (lib/settings/pinned-pages.ts). */
  pinnedPages: string[]
}

export const DEFAULT_DISPLAY_PREFS: DisplayPrefs = {
  defaultLandingPath: null,
  tableDensity: 'comfortable',
  theme: 'system',
  navOpenGroups: null,
  singleKeyShortcuts: true,
  pinnedPages: [],
}

export function sanitizeTableDensity(v: unknown): TableDensity {
  return (TABLE_DENSITIES as readonly string[]).includes(v as string)
    ? (v as TableDensity)
    : 'comfortable'
}

export function sanitizeTheme(v: unknown): Theme {
  return (THEMES as readonly string[]).includes(v as string)
    ? (v as Theme)
    : 'system'
}
