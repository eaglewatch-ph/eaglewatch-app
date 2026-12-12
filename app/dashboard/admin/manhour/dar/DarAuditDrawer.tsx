// app/dashboard/admin/manhour/dar/DarAuditDrawer.tsx
'use client';

import { useEffect, useState } from 'react';
import {
  Sheet, SheetContent, SheetHeader, SheetTitle,
} from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { loadDarAuditEntries, type AuditEntry, type AuditCategory } from './dar-dashboard-actions';
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows';
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target';
import { cn } from '@/lib/utils';
import { PhtDateTime } from '@/components/datetime/PhtDateTime';

const CATEGORY_TONE: Record<AuditCategory, string> = {
  dar:        'border-blue-200 text-blue-700',
  soundoff:   'border-emerald-200 text-emerald-700',
  movement:   'border-violet-200 text-violet-700',
  request:    'border-amber-200 text-amber-700',
  idof:       'border-zinc-300 text-zinc-700',
  deviation:  'border-rose-200 text-rose-700',
  other:      'border-zinc-200 text-zinc-500',
};

export function DarAuditDrawer({
  row,
  date,
  onClose,
}: {
  row: DarDashboardRow | null;
  date: string;
  onClose: () => void;
}) {
  const open = row !== null;
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [includeRelated, setIncludeRelated] = useState(false);

  useEffect(() => {
    if (!row) return;
    let cancelled = false;
    setLoading(true);
    setErr(null);
    setEntries([]);
    loadDarAuditEntries(row.detachment_id, date, includeRelated).then((res) => {
      if (cancelled) return;
      setLoading(false);
      if ('error' in res) setErr(res.error);
      else setEntries(res.entries);
    });
    return () => { cancelled = true; };
  }, [row, date, includeRelated]);

  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent side="right" className="w-full sm:w-[480px] lg:w-[560px] overflow-y-auto">
        <SheetHeader>
          <SheetTitle>
            Audit log — {row?.detachment_name ?? ''}
            <span className="block text-xs font-normal text-zinc-500 mt-0.5">{date}</span>
          </SheetTitle>
        </SheetHeader>
        <div className="mt-4 flex items-center gap-2">
          <Switch
            id="include-related"
            className={TAP_SLOP_FIXED_MD}
            checked={includeRelated}
            onCheckedChange={setIncludeRelated}
          />
          <Label htmlFor="include-related" className={cn(TAP_MD, 'text-xs text-zinc-600 cursor-pointer')}>
            Show related events (sound-off, movement, request, IDOF, deviation)
          </Label>
        </div>
        <div className="mt-4 space-y-3">
          {loading && <p className="text-sm text-zinc-500">Loading…</p>}
          {err && <p className="text-sm text-rose-700">{err}</p>}
          {!loading && !err && entries.length === 0 && (
            <p className="text-sm text-zinc-500">
              No {includeRelated ? '' : 'DAR '}events for this detachment + date.
            </p>
          )}
          {entries.map(e => {
            const tone = CATEGORY_TONE[e.category];
            return (
              <article key={e.id} className={`border-l-2 pl-3 py-1 ${tone.split(' ')[0]}`}>
                <div className="flex items-center gap-2">
                  <span className={`text-[9px] uppercase font-medium px-1 rounded border ${tone}`}>
                    {e.category}
                  </span>
                  <span className="text-xs font-mono text-zinc-700">{e.action}</span>
                </div>
                <div className="text-xs text-zinc-500 mt-0.5">
                  <PhtDateTime value={new Date(e.created_at)} preset="numeric" />
                  {e.actor_name && <> · {e.actor_name}</>}
                </div>
                {e.metadata && Object.keys(e.metadata).length > 0 && (
                  <pre className="text-[10px] bg-zinc-50 p-2 mt-1 rounded overflow-x-auto">
                    {JSON.stringify(e.metadata, null, 2)}
                  </pre>
                )}
              </article>
            );
          })}
        </div>
      </SheetContent>
    </Sheet>
  );
}
