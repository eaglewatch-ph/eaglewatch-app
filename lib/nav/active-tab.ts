// lib/nav/active-tab.ts
//
// Which tab of a section tab bar is the current one. A plain `startsWith` per
// tab lights two tabs whenever one tab's href prefixes another's (`/inspection`
// and `/inspection/det`), and `aria-current="page"` must sit on at most one
// link — so the answer is the LONGEST href that prefixes the path, or none.
// A prefix must end at a path boundary (`pathname === href` or `href + '/'`),
// like `isNavLinkActive` and `reportToolsTabForPath`, so `/stores-archive` is
// not under `/stores`.
// Shared by the McDonald's and Planet Sports bars so a test of the rule is a
// test of what they render.

export function activeTabHref(pathname: string, hrefs: readonly string[]): string | undefined {
  let best: string | undefined
  for (const href of hrefs) {
    if ((pathname === href || pathname.startsWith(href + '/')) && (best === undefined || href.length > best.length)) best = href
  }
  return best
}
