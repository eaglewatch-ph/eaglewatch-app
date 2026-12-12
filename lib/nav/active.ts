// lib/nav/active.ts
//
// When a sidebar link counts as the current page. Shared by NavItem and the
// nav tests, so a test of the rule is a test of what the sidebar renders.

export function isNavLinkActive(
  pathname: string,
  link: { href: string; exactMatch?: boolean; matchPrefixes?: string[]; excludePrefixes?: string[] },
): boolean {
  const under = (p: string) => pathname === p || pathname.startsWith(p + '/')
  // A #fragment (the supervisor guide's anchor) never reaches usePathname: compare the path alone.
  const href = link.href.split('#')[0]
  // A sub-tree that belongs to a different sidebar item (e.g. the inspection
  // detail pages under /mcdonalds that the Sound-off & Inspection item owns)
  // — without this both light up.
  if ((link.excludePrefixes ?? []).some(under)) return false
  return (
    pathname === href ||
    (!link.exactMatch && pathname.startsWith(href + '/')) ||
    (link.matchPrefixes ?? []).some(under)
  )
}

/** When a sidebar GROUP header counts as holding the current page: some `paths` entry covers it
 *  and no `excludePaths` entry does (a page another group owns — the same "under" rule as a
 *  link's excludePrefixes). Shared by NavGroup (highlight) and NavGroupMemory (auto-expand set). */
export function isGroupActive(
  pathname: string,
  group: { paths: string[]; excludePaths?: string[] },
): boolean {
  const under = (p: string) => pathname === p || pathname.startsWith(p + '/')
  if ((group.excludePaths ?? []).some(under)) return false
  return group.paths.some(under)
}
