// lib/offline/constants.ts
// Shared offline-queue constants with no React/DOM dependency, so UI that
// dispatches the manual-retry event (QueueFailedList) doesn't need to import
// the QueueRunner module (and its side-effecting register-handlers import).

/** Window event the QueueRunner listens for to drain on a manual Retry. */
export const QUEUE_RETRY_EVENT = 'ew-queue-retry'

/** The Guard Guide's saved copy: `meta.guide` (an ordered-seed resource) and its 30-day check stamp. Named here, and in
 *  clear-user-data.ts, so a fresh /login document clears them without importing the guide store. */
export const GUIDE_RESOURCE = 'guide'
export const GUIDE_CHECKED_KEY = 'guide:checked'
