'use client';

import dynamic from 'next/dynamic';
import type { ComponentProps } from 'react';
import type { AdminNotificationBell as AdminNotificationBellType } from './AdminNotificationBell';

// Lazy boundary for the admin notification bell. The bell (radix Popover +
// notification row subtree) is a client-only widget that ONLY ever renders for
// admins — the server Loader returns null for guards/SAs. Loading it through
// next/dynamic keeps the bell's JS in its own async chunk instead of the shared
// dashboard-layout bundle that every guard phone downloads (PWA perf overhaul,
// PR9). ssr:false because the bell is a top-corner widget with no SSR/LCP value
// (and reads live data client-side anyway) — it hydrates in just after paint.
const AdminNotificationBellLazy = dynamic(
  () => import('./AdminNotificationBell').then((m) => m.AdminNotificationBell),
  { ssr: false },
);

export function AdminNotificationBellClient(
  props: ComponentProps<typeof AdminNotificationBellType>,
) {
  return <AdminNotificationBellLazy {...props} />;
}
