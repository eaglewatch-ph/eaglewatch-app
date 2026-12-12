// lib/guard-guide/enabled.ts
//
// Kill-switch for the Guard Guide, pattern-matched to
// lib/deployment-soundoff/enabled.ts. Pure: safe to import anywhere.
//
// To switch the guide on, set (in the deployment env, or .env.local for dev):
//   GUARD_GUIDE_ENABLED=true
// Anything else, or unset, keeps it off for guards and supervisors. The admin
// tier can always open it (see canReachGuide in ./audience.ts).

export function isGuardGuideEnabled(): boolean {
  return process.env.GUARD_GUIDE_ENABLED === 'true'
}
