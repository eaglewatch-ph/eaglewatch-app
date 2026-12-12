'use client'

import { useRecentsTracker } from '@/lib/dashboard/launchpad/recents-tracker'

/**
 * Mount this once in the admin layout. Renders nothing — it just runs the
 * Recents tracking hook on every navigation.
 */
export default function RecentsTracker(): null {
  useRecentsTracker()
  return null
}
