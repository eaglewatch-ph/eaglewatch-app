import { createClient } from '@/lib/supabase/server';
import { getAuthUser } from '@/lib/auth';
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs';
import { AdminNotificationBellClient } from './AdminNotificationBellClient';
import { readBellData } from '@/lib/notifications/bell-data';
import { getCachedBellData } from '@/lib/notifications/bell-cache';
import { isAdminRole } from '@/lib/roles';

export async function AdminNotificationBellLoader() {
  const user = await getAuthUser();
  if (!user) return null;
  // Role gate: skip queries for non-admins (Phase 2a is the admin unified inbox
  // only). Reads through the shared per-request profile snapshot — the layout
  // has already paid for that row, so this costs nothing. It used to issue its
  // own `profiles` select, which was a second read of the same row on every
  // admin page render.
  const roles = await getCurrentUserRoles();
  if (!isAdminRole(roles)) return null;

  // Counts RPC (one view scan) + recent-20; shared with the bell's
  // targeted-refresh action so badge math can't drift. Cached for a few seconds
  // per user because this component sits in the ROOT layout and so re-runs on
  // every refresh/revalidate in every open tab — see lib/notifications/bell-cache.
  const supabase = await createClient();
  const { unreadCount, recent } = await getCachedBellData(user.id, () =>
    readBellData(supabase as any),
  );
  return <AdminNotificationBellClient unreadCount={unreadCount} recent={recent} userId={user.id} />;
}
