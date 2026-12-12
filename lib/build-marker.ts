// Build identity stamped into every page as <meta name="ewi-build" content="<sha>:<host>">
// (root layout `metadata.other`). The production smoke reads it from /login to learn WHICH
// deployment is live; `unknown` parts mean the build ran outside Vercel.
// VERCEL_URL is the per-deployment host WITHOUT a scheme, but strip one defensively so the
// marker is always `<sha>:<host>`.
export function buildMarker(env: Record<string, string | undefined> = process.env): string {
  const sha = env.VERCEL_GIT_COMMIT_SHA?.trim() || 'unknown'
  const host =
    env.VERCEL_URL?.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '') || 'unknown'
  return `${sha}:${host}`
}
