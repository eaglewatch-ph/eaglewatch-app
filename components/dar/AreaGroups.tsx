// components/dar/AreaGroups.tsx
// Shared grouped-by-area layout: the admin By-Post matrix (MatrixLayout) and
// the supervisor-portal mobile cards (DARMobileCards) both render through this.
'use client';

import { useState } from 'react';
import type { RosterRow } from '@/lib/dar/build-roster';
import { summariseAreas, type SummaryRow } from '@/lib/detachment-areas/area-summary';
import { areaAccent, areaAccentTint } from '@/lib/detachment-areas/palette';
import { TAP_MD } from '@/lib/ui/tap-target';

export function AreaGroups(props: {
  rows: RosterRow[];
  leadPostName: (postId: string | null) => string | null;
  renderArea: (areaRows: RosterRow[]) => React.ReactNode;
  defaultCollapsed?: (areaId: string | null) => boolean;
}) {
  const { rows, leadPostName, renderArea, defaultCollapsed } = props;

  const summaryRows: SummaryRow[] = rows.map((r) => ({
    area_id: r.area_id,
    area_name: r.area_name,
    area_sort: r.area_sort,
    area_color: r.area_color,
    shift: r.shift,
    guard_id: r.guard_id,
  }));
  const { areas } = summariseAreas(summaryRows);

  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const area of areas) {
      if (area.area_id != null && defaultCollapsed?.(area.area_id)) {
        initial.add(area.area_id);
      }
    }
    return initial;
  });

  // FLAT FALLBACK: no real areas — render exactly like today's flat table,
  // zero group chrome.
  if (areas.length <= 1 && (areas[0]?.area_id ?? null) == null) {
    return <>{renderArea(rows)}</>;
  }

  const rowsByArea = new Map<string | null, RosterRow[]>();
  for (const r of rows) {
    const arr = rowsByArea.get(r.area_id) ?? [];
    arr.push(r);
    rowsByArea.set(r.area_id, arr);
  }

  function toggle(areaId: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(areaId)) next.delete(areaId);
      else next.add(areaId);
      return next;
    });
  }

  return (
    <>
      {areas.map((area, i) => {
        if (area.area_id == null) {
          const areaRows = rowsByArea.get(null) ?? [];
          if (areaRows.length === 0) return null;
          // Ungrouped posts float to the top bare — no header/section wrapper.
          return <div key="ungrouped">{renderArea(areaRows)}</div>;
        }

        const areaId = area.area_id;
        const areaRows = rowsByArea.get(areaId) ?? [];
        const accent = areaAccent(area.area_color, i);
        const isCollapsed = collapsed.has(areaId);
        const postCount = new Set(areaRows.map((r) => r.post_id)).size;

        // The area's resolved lead post(s) — stamped on every row via
        // area_lead_post_id, so the header names the lead even when the lead
        // post floats in the ungrouped pool (ANE) or is a covers_all commander.
        const leadIds = [...new Set(areaRows.map((r) => r.area_lead_post_id).filter((x): x is string => !!x))];
        const leadNames = leadIds
          .map((id) => leadPostName(id))
          .filter((name): name is string => !!name);

        return (
          <section
            key={areaId}
            className="rounded-xl border border-zinc-200 bg-white mb-3.5 overflow-hidden"
          >
            <div
              role="button"
              tabIndex={0}
              aria-expanded={!isCollapsed}
              onClick={() => toggle(areaId)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggle(areaId);
                }
              }}
              className={`flex items-center gap-2.5 px-3.5 py-2.5 cursor-pointer border-l-4 select-none ${TAP_MD}`}
              style={{ borderLeftColor: accent, backgroundColor: areaAccentTint(accent) }}
            >
              <span
                className={`inline-block transition-transform ${isCollapsed ? '-rotate-90' : ''}`}
                aria-hidden="true"
              >
                ▾
              </span>
              <span className="text-[15px] font-semibold text-zinc-900">{area.area_name}</span>
              {leadNames.length > 0 && (
                <span className="text-[11px] rounded-full border border-zinc-200 bg-white px-2 py-0.5 text-zinc-600">
                  lead · {leadNames.join(', ')}
                </span>
              )}
              <span className="text-xs text-zinc-500">{postCount} posts</span>
              <span className="ml-auto flex items-center gap-3 text-xs">
                <span className="font-semibold text-zinc-700">
                  DS <span className="font-semibold">{area.ds}</span> · NS{' '}
                  <span className="font-semibold">{area.ns}</span>
                </span>
                {area.unmanned === 0 ? (
                  <span className="font-medium text-emerald-600">✓ all manned</span>
                ) : (
                  <span className="font-medium text-amber-600">⚠ {area.unmanned} unmanned</span>
                )}
              </span>
            </div>
            {!isCollapsed && <div>{renderArea(areaRows)}</div>}
          </section>
        );
      })}
    </>
  );
}
