// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/MatrixLayout.tsx
'use client';

import EmployeePicker from '@/components/pickers/EmployeePicker';
import { DAR_STATUS_CODES, statusColor } from '@/lib/dar/status-codes';
import type { RosterRow } from '@/lib/dar/build-roster';
import { formatPhtTime, buildPhtTimestamp } from '@/lib/dar/pht-time';
import { PhotoEvidenceCell } from './PhotoEvidenceCell';
import { AreaGroups } from '@/components/dar/AreaGroups';
import { cn } from '@/lib/utils';
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target';

type Guard = { id: string; full_name: string; employee_no: string; guard_code: string | null };

// Static class lookup (Tailwind v4 needs literal class strings — no interpolation).
const COLOR_CLASSES: Record<string, { bg: string; border: string }> = {
  emerald: { bg: 'bg-emerald-50', border: 'border-emerald-200' },
  slate:   { bg: 'bg-slate-50',   border: 'border-slate-200' },
  sky:     { bg: 'bg-sky-50',     border: 'border-sky-200' },
  amber:   { bg: 'bg-amber-50',   border: 'border-amber-200' },
  violet:  { bg: 'bg-violet-50',  border: 'border-violet-200' },
  rose:    { bg: 'bg-rose-50',    border: 'border-rose-200' },
  zinc:    { bg: 'bg-zinc-50',    border: 'border-zinc-200' },
};

const DEFAULT_COLOR = COLOR_CLASSES.zinc;

// Unique post-ordering across BOTH shifts. Iterating only DS rows (the
// previous shape) silently dropped NS-only posts (e.g. an ADC slot with
// shift_filter='NS') from the table — those rows existed in React state
// and were sent on submit, so the user got "Unmanned post {uuid}/NS
// requires a reason" for a row they couldn't see.
function distinctPosts(rows: RosterRow[]) {
  const seen = new Set<string>();
  type PostRow = { post_id: string; post_name: string; command_role: 'dc' | 'adc' | null; is_historical: boolean };
  const ordered: PostRow[] = [];
  for (const r of rows) {
    if (!seen.has(r.post_id)) {
      seen.add(r.post_id);
      ordered.push({
        post_id: r.post_id,
        post_name: r.post_name,
        command_role: r.command_role,
        is_historical: r.is_historical,
      });
    }
  }
  return ordered;
}

export function MatrixLayout(props: {
  rows: RosterRow[];
  guards: Guard[];
  workDate: string;
  onChange: (idx: number, patch: Partial<RosterRow>) => void;
  onOpenRelief?: (darEntryId: string) => void;
}) {
  const guardLabel = (id: string | null) =>
    !id ? '' : props.guards.find(g => g.id === id)?.full_name ?? `Guard ${id.slice(0, 8)}`;

  // Renders one <table> for the given subset of rows (either the full
  // roster in the flat/no-area path, or a single area's rows when grouped).
  // IMPORTANT: dsIdx/nsIdx are always resolved against the FULL props.rows —
  // areaRows is only an iteration order, never an index source. Getting this
  // wrong would make onChange write to the wrong row.
  function renderPostTable(areaRows: RosterRow[]) {
    const postRows = distinctPosts(areaRows);
    return (
      <table className="w-full min-w-[640px] text-sm border-collapse">
        <thead>
          <tr className="bg-zinc-100 text-xs uppercase tracking-wider text-zinc-600">
            <th className="px-3 py-2 text-left w-12">#</th>
            <th className="px-3 py-2 text-left">Post</th>
            <th className="px-3 py-2 text-left bg-sky-100">DS — guard / status / in / out</th>
            <th className="px-3 py-2 text-left bg-violet-100">NS — guard / status / in / out</th>
          </tr>
        </thead>
        <tbody>
          {postRows.map((post, i) => {
            const dsIdx = props.rows.findIndex(r => r.post_id === post.post_id && r.shift === 'DS');
            const nsIdx = props.rows.findIndex(r => r.post_id === post.post_id && r.shift === 'NS');
            const ds = dsIdx >= 0 ? props.rows[dsIdx] : null;
            const ns = nsIdx >= 0 ? props.rows[nsIdx] : null;
            // A row is an "excess permanent" if it's a permanent post AND either
            // of its shifts is in overshoot. mismatchKind is stamped PER SHIFT, so
            // a BOTH-shift post can be 'match' on DS and 'overshoot' on NS — checking
            // only one (e.g. ds ?? ns) misses the BOTH-shift overshoot case.
            const postType = ds?.post_type ?? ns?.post_type;
            const isExcessPermanent =
              postType === 'permanent' &&
              (ds?.mismatchKind === 'overshoot' || ns?.mismatchKind === 'overshoot');
            const isLead = ds?.is_area_lead || ns?.is_area_lead;
            return (
              <tr
                key={post.post_id}
                className={`border-t${isExcessPermanent ? ' bg-zinc-50 opacity-60' : ''}`}
              >
                <td className="px-3 py-2 text-zinc-400">{i + 1}</td>
                <td className="px-3 py-2 font-medium">
                  {post.post_name}
                  {post.command_role ? (
                    <span className="ml-2 text-xs px-1.5 py-0.5 rounded bg-zinc-200">
                      {post.command_role.toUpperCase()}
                    </span>
                  ) : null}
                  {isLead && (
                    <span className="ml-2 text-[9.5px] font-bold tracking-wide align-middle rounded bg-blue-100 text-blue-700 px-1.5 py-0.5">LEAD</span>
                  )}
                  {isExcessPermanent && (
                    <span className="ml-2 text-xs px-1.5 py-0.5 rounded bg-rose-100 text-rose-800">
                      Over IDOF — contact admin
                    </span>
                  )}
                  {post.is_historical && (
                    <span
                      className="ml-2 text-xs px-1.5 py-0.5 rounded bg-zinc-200 text-zinc-600"
                      title="This post has been deactivated — shown only because it has an entry on this date"
                    >
                      Deactivated
                    </span>
                  )}
                </td>
                <td className="px-3 py-2 bg-sky-50/40">
                  {ds ? (
                    <Cell row={ds} idx={dsIdx} guardLabel={guardLabel} workDate={props.workDate} onChange={props.onChange} onOpenRelief={props.onOpenRelief} />
                  ) : (
                    <span className="text-zinc-400 italic">post not scheduled for DS</span>
                  )}
                </td>
                <td className="px-3 py-2 bg-violet-50/40">
                  {ns ? (
                    <Cell row={ns} idx={nsIdx} guardLabel={guardLabel} workDate={props.workDate} onChange={props.onChange} onOpenRelief={props.onOpenRelief} />
                  ) : (
                    <span className="text-zinc-400 italic">post not scheduled for NS</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    );
  }

  const hasAreas = props.rows.some(r => r.area_id != null);

  if (!hasAreas) {
    return (
      <div className="overflow-x-auto overscroll-x-contain border rounded-lg">
        {renderPostTable(props.rows)}
      </div>
    );
  }

  return (
    <AreaGroups
      rows={props.rows}
      leadPostName={(postId) => props.rows.find(r => r.post_id === postId)?.post_name ?? null}
      renderArea={(areaRows) => (
        <div className="overflow-x-auto overscroll-x-contain">{renderPostTable(areaRows)}</div>
      )}
    />
  );
}

function Cell(props: {
  row: RosterRow;
  idx: number;
  guardLabel: (id: string | null) => string;
  workDate: string;
  onChange: (idx: number, patch: Partial<RosterRow>) => void;
  onOpenRelief?: (darEntryId: string) => void;
}) {
  const { row, idx, onChange } = props;
  const colorRoot = statusColor(row.status_code);
  const colorClasses = COLOR_CLASSES[colorRoot] ?? DEFAULT_COLOR;

  return (
    <div className="space-y-1">
      <EmployeePicker
        name={`r-${row.post_id}-${row.shift}-guard`}
        recentKey="dar-roster-guard"
        defaultValue={row.guard_id ?? undefined}
        defaultLabel={props.guardLabel(row.guard_id)}
        placeholder="(unmanned — leave blank)"
        onChange={emp => onChange(idx, { guard_id: emp?.id ?? null })}
        searchOpts={{ activeOnly: true }}
      />
      <div className="flex items-center gap-1">
        <select
          value={row.status_code}
          onChange={e => onChange(idx, { status_code: e.target.value })}
          className={cn('text-base md:text-xs rounded border px-2 py-1', colorClasses.bg, colorClasses.border, TAP_SELECT_MD)}
        >
          {DAR_STATUS_CODES.map(s => (
            <option key={s.code} value={s.code}>{s.code} — {s.label}</option>
          ))}
        </select>
        {row.suggested_status_code && row.suggested_status_code !== row.status_code && (
          <button
            type="button"
            className={cn('text-xs text-amber-700 underline', TAP_MD)}
            onClick={() => onChange(idx, { status_code: row.suggested_status_code! })}
          >
            apply {row.suggested_status_code}
          </button>
        )}
      </div>
      <div className="flex gap-1 text-xs">
        <input
          type="time"
          className={cn('w-20 border rounded px-1', row.time_prefilled && 'text-zinc-400 italic', TAP_MD)}
          title={row.time_prefilled ? 'Scheduled default — edit to confirm' : undefined}
          value={formatPhtTime(row.time_in)}
          onChange={e => onChange(idx, { time_in: buildPhtTimestamp(e.target.value, props.workDate), time_prefilled: false })}
        />
        <span className="text-zinc-400">→</span>
        <input
          type="time"
          className={cn('w-20 border rounded px-1', row.time_prefilled && 'text-zinc-400 italic', TAP_MD)}
          title={row.time_prefilled ? 'Scheduled default — edit to confirm' : undefined}
          value={formatPhtTime(row.time_out)}
          onChange={e => onChange(idx, { time_out: buildPhtTimestamp(e.target.value, props.workDate), time_prefilled: false })}
        />
      </div>
      {row.guard_id == null && row.draft_or_submitted !== 'draft' && row.dar_entry_id && props.onOpenRelief && (
        <button type="button"
          onClick={() => props.onOpenRelief!(row.dar_entry_id!)}
          className={cn('text-xs text-emerald-700 underline', TAP_MD)}>
          Record relief…
        </button>
      )}
      {row.draft_or_submitted !== 'draft' && row.dar_entry_id && (
        <PhotoEvidenceCell
          darEntryId={row.dar_entry_id}
          photoUrls={row.photo_urls ?? []}
          onUpdate={urls => onChange(idx, { photo_urls: urls })}
        />
      )}
    </div>
  );
}

