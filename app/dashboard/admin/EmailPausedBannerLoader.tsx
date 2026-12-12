import { EmailPausedBanner } from './EmailPausedBanner'

type PauseState = { paused: boolean; until: string | null }

// Streams the "emails paused" banner so the layout's first paint never waits on
// the app_settings read. The layout starts `pause` before its RBAC chain (the
// read overlaps it) and mounts this inside <Suspense>; the admin gate itself
// stays awaited in the layout, never behind this boundary.
export async function EmailPausedBannerLoader({
  pause,
  canResume,
}: {
  pause: Promise<PauseState>
  canResume: boolean
}) {
  const state = await pause
  if (!state.paused) return null
  return <EmailPausedBanner until={state.until} canResume={canResume} />
}
