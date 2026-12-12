// lib/uir/sections.ts
// One UIR section per client. Each client tab bar owns its own copy of the
// Queue / Approved / Compliance pages, hard-scoped to that client's stores and
// detachments, so a McDonald's SA never sees a Planet Sports UIR and vice versa.
//
// McDonald's keeps the original `/uir` base path: it is the URL every UIR deep
// link already points at (share links, notification emails, the trash restore
// path, `/uir/<id>` detail pages), so moving it would break live links.

export type UirSectionKey = 'mcdonalds' | 'planet-sports' | 'other'

export type UirSectionDef = {
  key: UirSectionKey
  /**
   * `clients.name` — the hard scope for every query in the section, or `null`
   * for the catch-all section, which scopes to every client that does NOT have
   * a section of its own (plus any UIR whose client could not be derived).
   */
  clientName: string | null
  /** Human label for headings and empty states. */
  label: string
  /** Route prefix for the section's Queue / Approved / Compliance tabs. */
  basePath: string
}

export const UIR_SECTIONS: Record<UirSectionKey, UirSectionDef> = {
  mcdonalds: {
    key: 'mcdonalds',
    clientName: 'McDonalds',
    label: "McDonald's",
    basePath: '/dashboard/reports/securityassistant/uir',
  },
  'planet-sports': {
    key: 'planet-sports',
    clientName: 'Planet Sports',
    label: 'Planet Sports',
    basePath: '/dashboard/reports/securityassistant/planet-sports/uir',
  },
  // The catch-all. Without it, a UIR filed against any of the ~89 clients that
  // have no section of their own is unreachable: it appears in no queue and
  // nobody can approve it (22 were pending this way when the sections landed).
  // Scoped by EXCLUDING the clients that do own a section, so a client added
  // later shows up here automatically rather than silently going missing.
  other: {
    key: 'other',
    clientName: null,
    label: 'Other Clients',
    basePath: '/dashboard/reports/securityassistant/other-clients/uir',
  },
}

/**
 * The line under a section's heading describing what the viewer is looking at.
 *
 * The catch-all needs its own wording: it spans many clients, so "All Other
 * Clients stores" is both wrong and unreadable.
 */
export function uirScopeSubtitle(
  section: UirSectionDef,
  isAdmin: boolean,
  storeCount: number,
): string {
  if (section.clientName === null) {
    return isAdmin
      ? 'Every client without its own UIR section.'
      : `${storeCount} store${storeCount === 1 ? '' : 's'} assigned to you, across clients with no UIR section.`
  }
  return isAdmin
    ? `All ${section.label} stores.`
    : `${storeCount} ${section.label} store${storeCount === 1 ? '' : 's'} assigned to you.`
}

/** The sections that hard-scope to one named client — i.e. everything the
 *  catch-all section excludes. */
export const NAMED_UIR_CLIENT_NAMES: string[] = Object.values(UIR_SECTIONS)
  .map((s) => s.clientName)
  .filter((n): n is string => n !== null)

/** Statistics is a single cross-client explorer; a section links to it with its
 *  own client preselected rather than owning a second copy of the page. */
export const UIR_STATS_PATH = '/dashboard/reports/securityassistant/uir/stats'
