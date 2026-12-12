'use client';

import { useEffect, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useSafeRefresh } from '@/lib/ui/safe-refresh';

// Subscribes to dar_entries (the viewed date) + dar_supervisor_coverage + supervisor_notifications
// + dar_entries filings of ANY date. The third channel surfaces deadline escalations as they fire
// (cron writes to supervisor_notifications, which flips the dashboard's
// Status/Mismatch columns when a refresh is triggered).
// The fourth exists because "Days without DAR" changes when a site files for an OLDER date, which the
// work_date-scoped first channel never sees. A draft is not a filing, so only submitted/amended count.
// Debounces the (silent, probed) refresh so a burst of writes only triggers one refresh.
export function DarDashboardRealtime({
  date,
  detachmentIds,
}: {
  date: string;
  detachmentIds: string[];
}) {
  const safeRefresh = useSafeRefresh();
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The parent passes a fresh `rows.map(...)` array every render, so depending
  // on the array reference would re-subscribe all 4 channels on every parent
  // re-render (selection toggle, drawer open, toast). The effect only needs to
  // know whether there's anything to watch — depend on a stable boolean so we
  // re-subscribe only when the date changes or the page flips empty/non-empty.
  const hasRows = detachmentIds.length > 0;

  useEffect(() => {
    if (!hasRows) return;
    const supabase = createClient();
    // Unique topic suffix per (re)subscribe. supabase.channel() dedupes by topic
    // on the singleton browser client, so a static name returns the PREVIOUS,
    // still-joined channel whenever this effect re-runs (a date / detachment
    // filter change, or a remount) — and adding a postgres_changes listener to
    // an already-subscribed channel throws "cannot add postgres_changes
    // callbacks … after subscribe()". A fresh suffix guarantees a fresh channel.
    const rt = Math.random().toString(36).slice(2);

    const fire = () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => { void safeRefresh({ silent: true }); }, 600);
    };

    const ch1 = supabase
      .channel(`dar-dashboard-entries:${rt}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'dar_entries',
        filter: `work_date=eq.${date}`,
      }, fire)
      .subscribe();

    const ch2 = supabase
      .channel(`dar-dashboard-coverage:${rt}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'dar_supervisor_coverage',
      }, fire)
      .subscribe();

    // PR 3 Task 23: supervisor_notifications insert = a deadline escalation
    // (or DC reminder, late submission, etc.) just fired. Refresh the
    // dashboard so admins see the new state without manual reload.
    const ch3 = supabase
      .channel(`dar-dashboard-supervisor-notifs:${rt}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'supervisor_notifications',
      }, fire)
      .subscribe();

    // Days without DAR: any filing, any date (no work_date filter). Shares the same debounce.
    const ch4 = supabase
      .channel(`dar-dashboard-days-without:${rt}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'dar_entries',
        filter: 'draft_or_submitted=in.(submitted,amended)',
      }, fire)
      // A draft flipping to submitted/amended is an UPDATE. DELETE is left out on purpose: realtime does
      // not apply column filters to it.
      .on('postgres_changes', {
        event: 'UPDATE',
        schema: 'public',
        table: 'dar_entries',
        filter: 'draft_or_submitted=in.(submitted,amended)',
      }, fire)
      .subscribe();

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      void supabase.removeChannel(ch1);
      void supabase.removeChannel(ch2);
      void supabase.removeChannel(ch3);
      void supabase.removeChannel(ch4);
    };
  }, [date, hasRows, safeRefresh]);

  return null;
}
