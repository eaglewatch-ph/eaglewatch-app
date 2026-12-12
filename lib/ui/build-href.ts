// lib/ui/build-href.ts
//
// Build a pagination/filter href by merging a base params object with
// overrides, dropping empty values, and URL-encoding what's left. Shared by
// PaginationFooter (and any other component that links to "this same page,
// with N changed").

export function buildHrefWithParams(
  basePath: string,
  params: Record<string, string | undefined>,
  overrides: Record<string, string | undefined>,
): string {
  const merged: Record<string, string | undefined> = { ...params, ...overrides }
  const qp = Object.entries(merged)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
    .join('&')
  return `${basePath}${qp ? `?${qp}` : ''}`
}
