// app/dashboard/admin/manhour/dar/DarColumnToggles.tsx
'use client';

import { useEffect, useState } from 'react';
import { DAR_COLUMN_GROUPS, readHiddenCols, writeHiddenCols, type DarColumnId } from '@/lib/dar/column-groups';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';

export function DarColumnToggles() {
  const [hidden, setHidden] = useState<Set<DarColumnId>>(new Set());
  const [open, setOpen] = useState(false);

  useEffect(() => { setHidden(readHiddenCols()); }, []);

  const toggle = (id: DarColumnId) => {
    setHidden(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      writeHiddenCols(next);
      return next;
    });
  };

  const hiddenCss = Array.from(hidden)
    .map(id => DAR_COLUMN_GROUPS.find(g => g.id === id)?.cssClass)
    .filter(Boolean)
    .map(cls => `.${cls} { display: none !important; }`)
    .join('\n');

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className={cn('text-xs px-3 py-1 rounded border border-zinc-300 hover:bg-zinc-50', TAP_MD)}
      >
        Columns ({DAR_COLUMN_GROUPS.length - hidden.size}/{DAR_COLUMN_GROUPS.length})
      </button>
      {open && (
        <div className="absolute right-0 top-8 z-20 bg-white border border-zinc-200 rounded shadow-lg p-3 w-64 text-sm space-y-1">
          {DAR_COLUMN_GROUPS.map(g => (
            <label key={g.id} className={cn('flex items-center gap-2 cursor-pointer', TAP_MD)}>
              {/* tap-ok: a native checkbox can't take a hit-slop (replaced element,
                  no ::before); the wrapping <label> above carries TAP_MD instead,
                  making the full 44px row the tap target */}
              <input
                type="checkbox"
                checked={!hidden.has(g.id)}
                onChange={() => toggle(g.id)}
              />
              {g.label}
            </label>
          ))}
        </div>
      )}
      <style dangerouslySetInnerHTML={{ __html: hiddenCss }} />
    </div>
  );
}
