// User-facing messages raised by the detachments_pool_integrity trigger
// (supabase/migrations/20261012120000_sub_detachments_schema.sql). The trigger text and this
// file must match exactly — pool-copy-drift.test.ts reads the migration and fails on drift.
// mapTerminationDbError (lib/detachments/termination.ts) lets these through its allowlist.
export const POOL_COPY = {
  selfParent: "A detachment can't be its own main detachment.",
  parentMissing: 'The chosen main detachment no longer exists.',
  parentIsSub: 'The chosen main detachment is itself a sub-detachment — pick its main detachment instead.',
  hasSubs: "This detachment has its own sub-detachments, so it can't become a sub-detachment.",
  mainOffice: "The Eaglewatch main office can't be part of a main/sub group.",
  clientArea: 'A sub-detachment must have the same company and area as its main detachment.',
  parentNotLive: 'A live sub-detachment needs a live main detachment — reactivate the main detachment first, or unlink it.',
  mainClientArea: "Unlink this detachment's sub-detachments before changing its company or area.",
  mainEnds: 'Terminate or unlink its live sub-detachments before ending this main detachment.',
} as const

export const POOL_DB_TEXTS: readonly string[] = Object.values(POOL_COPY)
