// lib/notifications/collect-supervisor-ids.ts
// Pure: fold detachment-supervisor + coverage rows into a deduped recipient
// user-id list. A supervisor employee may map to several login accounts
// (linked_user_ids). Permanent-out supervisors are SKIPPED — their
// detachment_supervisors rows persist as the historical record (PR #634
// save-guard), so without this filter a dismissed supervisor would keep
// receiving detachment notifications/emails forever. Callers must select
// `status` in the employees embed for the filter to bite.

import { isPermanentOutStatus } from '@/lib/employee-statuses'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function collectSupervisorUserIds(supRows: any[] | null | undefined, covRows: any[] | null | undefined): string[] {
  const ids = new Set<string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const add = (rows: any[] | null | undefined) => {
    for (const r of (rows ?? [])) {
      const e = r?.employees
      if (!e || isPermanentOutStatus(e.status)) continue
      if (e.user_id) ids.add(e.user_id)
      for (const lid of (e.linked_user_ids ?? [])) if (typeof lid === 'string') ids.add(lid)
    }
  }
  add(supRows); add(covRows)
  return [...ids]
}
