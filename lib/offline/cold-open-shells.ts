// lib/offline/cold-open-shells.ts
// Pure helper for the offline hub's parameterized-form picker (PR3). Given the
// request URLs cached in the SW shell cache (SHELL_CACHE_NAME) (from
// caches.open(...).keys()), return the set of detachment ids that have a cached
// shell for a given form path — i.e. detachments the supervisor can truly
// cold-open offline (others fall through to the /offline hub, spec §10). Pure:
// no IO, no Cache API; the caller passes already-read URLs. Never throws.

export function cachedDetIds(cachedUrls: string[], formPath: string): Set<string> {
  const out = new Set<string>()
  for (const raw of cachedUrls) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.pathname !== formPath) continue
    const det = url.searchParams.get('det')
    if (det) out.add(det)
  }
  return out
}
