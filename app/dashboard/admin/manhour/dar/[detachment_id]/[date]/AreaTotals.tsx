// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/AreaTotals.tsx
'use client';

import type { RosterRow } from '@/lib/dar/build-roster';
import { summariseAreas, type SummaryRow } from '@/lib/detachment-areas/area-summary';
import { areaAccent } from '@/lib/detachment-areas/palette';

// Historical (deactivated-post) rows are display-only in the matrix below —
// excluded here too so "total posts today" doesn't count a post that no
// longer exists operationally.
function toSummaryRows(rows: RosterRow[]): SummaryRow[] {
  return rows.filter((r) => !r.is_historical).map((r) => ({
    area_id: r.area_id,
    area_name: r.area_name,
    area_sort: r.area_sort,
    area_color: r.area_color,
    shift: r.shift,
    guard_id: r.guard_id,
  }));
}

// Dark, top-of-page strip: grand DS/NS totals + unmanned callout, plus a row
// of per-area breakdown pills. Live off the editable `rows` state so counts
// (esp. unmanned) update as the supervisor assigns guards.
export function AreaGrandStrip(props: { rows: RosterRow[] }) {
  const { areas, grand } = summariseAreas(toSummaryRows(props.rows));

  return (
    <>
      <div className="rounded-xl bg-slate-900 text-white px-5 py-3.5 flex flex-wrap items-center gap-x-6 gap-y-2 mb-3">
        <div className="text-[10.5px] tracking-wider uppercase text-slate-400 font-semibold">
          All areas · total posts today
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="text-3xl font-bold text-sky-300 tabular-nums">{grand.ds}</span>
          <span className="text-xs text-slate-300">DS posts</span>
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="text-3xl font-bold text-violet-300 tabular-nums">{grand.ns}</span>
          <span className="text-xs text-slate-300">NS posts</span>
        </div>
        {grand.unmanned > 0 && (
          <span className="text-rose-300 text-xs ml-auto">
            ⚠ {grand.unmanned} post{grand.unmanned === 1 ? '' : 's'} unmanned
          </span>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5 mb-4">
        {areas.map((area, i) => {
          if (area.area_id == null) return null;
          return (
            <span
              key={area.area_id}
              className="text-[11px] rounded-full border border-zinc-200 bg-white px-2.5 py-0.5 text-zinc-600 inline-flex items-center gap-1.5"
            >
              <span
                style={{ backgroundColor: areaAccent(area.area_color, i) }}
                className="inline-block w-2 h-2 rounded-[2px]"
              />
              {area.area_name}
              <span className="font-semibold text-zinc-900 tabular-nums">
                DS {area.ds} · NS {area.ns}
              </span>
            </span>
          );
        })}
      </div>
    </>
  );
}

// Light, bottom-of-page bar: grand total recap + additive per-area breakdown
// string. Live off the editable `rows` state.
export function AreaGrandFoot(props: { rows: RosterRow[] }) {
  const { areas, grand } = summariseAreas(toSummaryRows(props.rows));

  // Include the ungrouped bucket (labelled "Unassigned") so the "= …" line
  // actually reconciles with the grand total — named areas alone would sum to
  // less than `grand` whenever a detachment has ungrouped posts (e.g. the ANE
  // supervisor posts that float to the top).
  const breakdown = areas
    .map((a) => `${a.area_id == null ? 'Unassigned' : a.area_name} ${a.ds}/${a.ns}`)
    .join(' · ');

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 px-4.5 py-3 flex flex-wrap items-center gap-4 mt-1">
      <span className="text-[10.5px] tracking-wider uppercase text-slate-500 font-semibold">
        Grand total
      </span>
      <span className="text-sm font-semibold text-zinc-900 tabular-nums">DS {grand.ds}</span>
      <span className="text-sm font-semibold text-zinc-900 tabular-nums">NS {grand.ns}</span>
      {grand.unmanned > 0 && (
        <span className="text-sm font-semibold text-amber-600">⚠ {grand.unmanned} unmanned</span>
      )}
      {breakdown && (
        <span className="ml-auto text-zinc-400 text-xs">= {breakdown}</span>
      )}
    </div>
  );
}
