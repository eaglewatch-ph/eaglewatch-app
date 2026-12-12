// lib/cmdk/pages.ts
//
// The admin Cmd-K page list, derived from the sidebar's own config
// (lib/nav/admin-nav.ts) so the two cannot drift: every sidebar link is a
// palette page, plus the config's `paletteOnly` jumps, minus `palette: false`.
// sectionKey is derived via sectionKeyForPath, so the RBAC gate matches the
// sidebar's.

import { sectionKeyForPath } from '@/lib/admin-rbac/sections'
import { NAV_SECTIONS, NAV_FOOTER, isGroup, type NavLink } from '@/lib/nav/admin-nav'
import { isLinkVisible, visibleNavLinks, type NavViewer } from '@/lib/nav/visibility'
import type { PalettePage } from './types'

function toPalettePage(link: NavLink, group?: string): PalettePage {
  return {
    label: (link.palette ? link.palette.label : undefined) ?? link.label,
    href: link.href,
    // sectionKeyForPath does prefix matching on a bare pathname — strip any
    // query string first (e.g. Post Inspections "Detachment settings") so a
    // `?tab=` suffix doesn't make it fail to match and silently fall
    // through to "no section = not gated".
    sectionKey: sectionKeyForPath(link.href.split(/[?#]/)[0]),
    ...(group ? { group } : {}),
    ...(link.palette && link.palette.keywords ? { keywords: link.palette.keywords } : {}),
    ...(link.superAdminOnly ? { superAdminOnly: true } : {}),
    ...(link.guardOnly ? { guardOnly: true } : {}),
    ...(link.requiresArrival ? { requiresArrival: true } : {}),
    ...(link.requiresGuide ? { requiresGuide: true } : {}),
    ...(link.icon ? { icon: link.icon } : {}),
  }
}

function buildPages(): PalettePage[] {
  const seen = new Set<string>()
  const pages: PalettePage[] = []
  const placed: Array<{ link: NavLink; group?: string }> = []
  for (const section of NAV_SECTIONS) {
    for (const e of section.entries) {
      if (isGroup(e)) placed.push(...e.items.map((link) => ({ link, group: e.label })))
      else placed.push({ link: e, group: section.heading })
    }
  }
  placed.push(...NAV_FOOTER.map((link) => ({ link })))

  for (const { link, group } of placed) {
    // A link shown in two sidebar groups (Biometrics Audit) is one page.
    if (link.palette === false || seen.has(link.href)) continue
    seen.add(link.href)
    pages.push(toPalettePage(link, group))
  }
  return pages
}

export const ADMIN_PAGES: ReadonlyArray<PalettePage> = buildPages()

/** The pages this viewer may see — the same gates the sidebar applies:
 *  section RBAC, super-admin-only items, guard-only pages (never in the admin palette), the Arrival Sound-Off
 *  kill-switch and the Guard Guide switch. Pure; the caller supplies the RBAC check. */
export function pagesForViewer(
  pages: ReadonlyArray<PalettePage>,
  viewer: {
    canView: (sectionKey: string) => boolean
    isSuperAdmin: boolean
    arrivalEnabled: boolean
    guideVisible: boolean
  },
): PalettePage[] {
  return pages.filter(
    (p) =>
      !p.guardOnly &&
      (!p.superAdminOnly || viewer.isSuperAdmin) &&
      (!p.requiresArrival || viewer.arrivalEnabled) &&
      (!p.requiresGuide || viewer.guideVisible) &&
      (p.sectionKey === null || viewer.canView(p.sectionKey)),
  )
}

/** The palette pages for any viewer: exactly the links their sidebar renders
 *  (lib/nav/visibility), palette-only jumps they may use, and Settings. One
 *  predicate for every role so the sidebar and the palette cannot drift. For an
 *  admin, `canView` is canSeeSectionLink(access, key). */
export function pagesForNav(v: NavViewer): PalettePage[] {
  const seen = new Set<string>()
  const out: PalettePage[] = []
  for (const { link, group } of [
    ...visibleNavLinks(v, { palette: true }),
    ...NAV_FOOTER.filter((l) => isLinkVisible(l, v, { palette: true })).map((link) => ({ link, group: undefined })),
  ]) {
    if (link.palette === false || seen.has(link.href)) continue
    seen.add(link.href)
    out.push(toPalettePage(link, group))
  }
  return out
}
