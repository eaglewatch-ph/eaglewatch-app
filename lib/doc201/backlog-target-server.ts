// lib/doc201/backlog-target-server.ts
// Service-role read of the owner-set 201 targets (backlog + expiring-soon).
//
// Always via the admin client, matching support-rates-server.ts and
// drain-thresholds.ts: `app_settings` RLS is
// `is_active_user() AND profiles.roles @> ARRAY['admin']`, so a caller-supplied
// server client returns [] — not an error — for any non-admin session. That
// would make the goal lines quietly disappear for some viewers rather than fail,
// which is the worst of both outcomes. The values are not sensitive (two
// integers and two months the Overview already renders), so widening the read
// is safe.
//
// Any failure resolves to no targets: a missing target just means the section
// renders as it did before targets existed. It must never take the tab down.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  NO_DOC201_TARGETS, allDoc201TargetKeys, resolveDoc201Targets,
  type Doc201BacklogTarget, type Doc201Targets,
} from './backlog-target'

/** Both targets in ONE app_settings read. */
export async function loadDoc201Targets(): Promise<Doc201Targets> {
  try {
    const sb = createAdminClient()
    const { data, error } = await (sb as any)
      .from('app_settings')
      .select('key, value')
      .in('key', allDoc201TargetKeys())
    if (error) {
      console.error('[doc201] loadDoc201Targets', { error })
      return NO_DOC201_TARGETS
    }
    return resolveDoc201Targets((data ?? []) as { key: string; value: string | null }[])
  } catch {
    return NO_DOC201_TARGETS
  }
}

/** The backlog target alone — the shape callers outside the Overview want. */
export async function loadBacklogTarget(): Promise<Doc201BacklogTarget | null> {
  return (await loadDoc201Targets()).backlog
}
