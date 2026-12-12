// lib/hooks/realtime-helpers.ts
// Pure helpers extracted from useDashboardRealtime so they can be unit-tested
// without React rendering.

export function createSeqGenerator(): () => number {
  let n = 0
  return () => ++n
}
