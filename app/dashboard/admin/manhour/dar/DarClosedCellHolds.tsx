'use client';

// "Held: closed payroll" — the office list of DAR lines that would have overwritten a closed-payroll time record at another site. The hold keeps the
// time record at site A (A stays paid) and waits here: Keep at A marks B's line Borrowed; Count at B moves the day's pay to B (it changes closed pay when
// a site is closed, so its confirm names each closed site, the saved time charts and what B's line writes); "Already sorted" rows only close. What the
// row shows is LIVE (the time record and B's line as they are now); the token it sends makes the database refuse if either moved since. Buttons only for
// an admin who can EDIT Manhour (canEdit).
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText } from '@/lib/ui/failure-text';
import { useSafeRefresh } from '@/lib/ui/safe-refresh';
import { isSignedOutRejection } from '@/lib/auth/signed-out';
import { formatDatePHT } from '@/lib/datetime/pht';
import type { OpenClosedHold, ClosedHoldAction, ClosedHoldChart } from '@/lib/dar/closed-cell-holds';
import { holdHours, hoursText, inOutText, sourceLabel } from '@/lib/dar/closed-hold-text';
import { resolveClosedCellHold } from './claim-clash-actions';
import { TAP_MD } from '@/lib/ui/tap-target';
import { PhtDate } from '@/components/datetime/PhtDate';

type Pending = { hold: OpenClosedHold; action: ClosedHoldAction };

/** The closed sites a Count changes: held = A's closed pay moves to B and B's own closed day is written; no_time_record = only B's (A has no record to lose). */
export function countClosedSites(h: OpenClosedHold): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  if (h.state === 'held' && h.aClosed) out.push({ id: h.aId, name: h.aName });
  if (h.bClosed) out.push({ id: h.bId, name: h.bName });
  return out;
}

const chartLine = (h: OpenClosedHold, c: ClosedHoldChart) =>
  `${c.detachmentId === h.aId ? h.aName : c.detachmentId === h.bId ? h.bName : 'another site'} ${c.periodCode} (${!c.hasSnapshot ? 'cannot be checked automatically' : c.signed ? 'signed' : 'not signed'})`;

/** Who hears about a decision: the resolver notifies whoever saved B's line, which may be an admin rather than B's supervisor. */
const filerOf = (h: OpenClosedHold) => `the person who filed ${h.bName}'s report${h.heldByName ? ` (${h.heldByName})` : ''}`;

/** The confirm text for Keep at A: no pay changes, B's line becomes Borrowed. */
export function closedHoldKeepText(h: OpenClosedHold): string {
  const day = formatDatePHT(h.workDate);
  return `${h.guardName} keeps counting at ${h.aName} for ${day}. ${h.bName}'s report marks ${h.guardName} as Borrowed, and ${filerOf(h)} is told.`;
}

/** The confirm text for Count at B: what the day looks like after, B's status, every closed site it changes, and the saved charts to check (VG-1, P3). */
export function closedHoldCountText(h: OpenClosedHold): string {
  const day = formatDatePHT(h.workDate);
  const g = h.guardName;
  const parts: string[] = [];
  if (h.state === 'held') {
    const was = h.cell ? ` (${inOutText(h.cell.timeIn, h.cell.timeOut)}, ${hoursText(holdHours(h.cell))})` : '';
    parts.push(`${g} will count at ${h.bName} for ${day}, not at ${h.aName}. ${h.aName}'s time record${was} is replaced by ${h.bName}'s report. ${filerOf(h)} is told.`);
  } else {
    parts.push(`${h.aName}'s time record for ${g} on ${day} was removed. ${g} will count at ${h.bName}, which writes their time record. ${filerOf(h)} is told.`);
  }
  const r = h.countResult;
  if (r) {
    const removed = h.state === 'held' ? holdHours(h.cell) : null;
    const removedText = removed !== null ? ` (${h.aName}'s ${removed.toFixed(2)} ${h.aClosed ? 'closed ' : ''}hours are removed)` : '';
    if (r.status && r.status !== 'present') {
      parts.push(`${h.bName}'s report says ${g} was ${h.bStatusLabel ?? r.status}: after this ${g} has ${(r.hours ?? 0).toFixed(2)} hours on ${day}${removedText}.`);
    } else {
      parts.push(`After this ${g} has ${hoursText(r.hours)} at ${h.bName} on ${day} (${inOutText(r.timeIn, r.timeOut)}).`);
    }
  }
  for (const s of countClosedSites(h)) parts.push(`${s.name}'s payroll for ${day} is closed: this changes closed pay.`);
  if (h.charts.length > 0) parts.push(`Check these saved time charts before using them for pay: ${h.charts.map(c => chartLine(h, c)).join(', ')}.`);
  return parts.join(' ');
}

function SourceLine({ h }: { h: OpenClosedHold }) {
  const A = h.aName;
  const B = h.bName;
  if (h.state === 'no_time_record') {
    return (
      <div className="mt-1 text-foreground">
        No time record: {A}&apos;s record for {h.guardName} on <PhtDate ymd={h.workDate} /> was removed. {h.guardName} is paid nowhere until you count them at <strong>{B}</strong>.
      </div>
    );
  }
  const cell = h.cell;
  const hours = holdHours(cell);
  // A report line that is not Present (Absent, Leave…) has no times: say what it says, or the row reads like missing data.
  const bStatus = h.bStatusCode && h.bStatusCode !== 'present' ? (h.bStatusLabel ?? h.bStatusCode) : null;
  const bSays = bStatus ? (h.bTimeIn || h.bTimeOut ? `${bStatus}, ${inOutText(h.bTimeIn, h.bTimeOut)}` : bStatus) : inOutText(h.bTimeIn, h.bTimeOut);
  const src = cell?.source ? (cell.source === 'soundoff' ? 'sound-offs' : sourceLabel(cell.source)) : 'its time record';
  return (
    <div className="mt-1 text-foreground" data-testid="hold-values">
      Paid at <strong>{A}</strong> ({cell ? inOutText(cell.timeIn, cell.timeOut) : 'no time record'}{hours !== null ? `, ${hoursText(hours)}` : ''}, {src}).{' '}
      {B}&apos;s report{h.heldByName ? ` (${h.heldByName})` : ''} says {bSays}{h.holdCount > 1 ? `, ${h.holdCount} times` : ''}.
    </div>
  );
}

/** `timeRecordHrefs`: hold id -> the DMC page (payroll checks) for A's site and the period holding the day; the page leaves out viewers without Manhour DMC view. */
export function DarClosedCellHolds({ holds, canEdit, failed = false, timeRecordHrefs = {} }: { holds: OpenClosedHold[]; canEdit: boolean; failed?: boolean; timeRecordHrefs?: Record<string, string> }) {
  const router = useRouter();
  const safeRefresh = useSafeRefresh();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (p: Pending) => {
    setBusy(true);
    try {
      const h = p.hold;
      const res = await resolveClosedCellHold({
        holdId: h.id,
        action: p.action,
        expectedToken: h.token,
        expectedClosedSiteIds: p.action === 'count' ? countClosedSites(h).map(s => s.id) : null,
      });
      setPending(null);
      if ('error' in res) {
        toast.error(res.error);
        if (res.refresh) void safeRefresh();   // the action revalidated nothing: reload the stale list
        return;
      }
      const open = `Open ${res.bSiteName}'s report`;
      const openB = { label: open, onClick: () => router.push(res.bDarHref) };
      if (p.action === 'close') { toast.success('Done.'); return; }
      if (p.action === 'keep') {
        if (res.notified) toast.success(`Done. ${h.guardName} keeps counting at ${h.aName}. ${filerOf(h)} was told.`);
        else toast.success(`Done. ${h.guardName} keeps counting at ${h.aName}. ${filerOf(h)} could not be told.`, { action: openB });
        return;
      }
      const charts = h.charts.length > 0 ? ` Check the saved time charts before using them for pay: ${h.charts.map(c => chartLine(h, c)).join(', ')}.` : '';
      if (res.notified) toast.success(`Done. ${h.guardName} now counts at ${res.bSiteName}.${charts}`);
      else toast.success(`Done. ${h.guardName} now counts at ${res.bSiteName}. ${filerOf(h)} could not be told.${charts}`, { action: openB });
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'dar-closed-hold:resolve');
      setPending(null);
      toast.error(actionFailureText(e, 'Could not save that choice. Check your connection and try again; it may already be saved.'));
      if (!isSignedOutRejection(e)) void safeRefresh();
    } finally {
      setBusy(false);
    }
  };

  const btn = (label: string, h: OpenClosedHold, action: ClosedHoldAction) => (
    <button type="button" className={`rounded border px-3 py-1.5 text-sm ${TAP_MD}`} onClick={() => setPending({ hold: h, action })}>
      {label}
    </button>
  );
  const link = (label: string, href: string) => (
    <Link href={href} className={`rounded border px-3 py-1.5 text-sm ${TAP_MD} inline-flex items-center`}>{label}</Link>
  );
  const darHref = (h: OpenClosedHold) => `/dashboard/admin/manhour/dar/${h.bId}/${h.workDate}`;

  const body = (h: OpenClosedHold) => {
    const A = h.aName;
    const B = h.bName;
    if (h.state === 'sorted') {
      return (
        <div className="mt-2 flex items-center gap-3">
          <span className="text-emerald-800">Already sorted</span>
          {canEdit && btn('Close', h, 'close')}
        </div>
      );
    }
    const timeRecordHref = timeRecordHrefs[h.id];
    return (
      <>
        <SourceLine h={h} />
        {h.state === 'held' && (
          <div className={`mt-1 ${h.aClosed ? 'text-amber-900' : 'text-muted-foreground'}`}>
            {A}&apos;s payroll for this day is {h.aClosed ? 'closed' : 'open again'}.
          </div>
        )}
        {h.bLineNeeds && (
          <div className="mt-1 text-amber-900">{B}&apos;s report still needs the times for {h.guardName} before they can be counted there.</div>
        )}
        {canEdit && (
          <div className="mt-2 flex flex-wrap gap-2">
            {h.state === 'held' && btn(`Keep at ${A}`, h, 'keep')}
            {!h.bLineNeeds && btn(`Count at ${B}`, h, 'count')}
            {link(`Open ${B}'s report`, darHref(h))}
            {h.state === 'held' && timeRecordHref && link('Open the time record', timeRecordHref)}
            {h.state === 'held' && h.aClosed && link('Payroll periods', '/dashboard/admin/clients/payroll-periods')}
          </div>
        )}
      </>
    );
  };

  const titleOf = (p: Pending) => {
    if (p.action === 'close') return 'Close this one?';
    if (p.action === 'keep') return `Keep ${p.hold.guardName} at ${p.hold.aName}?`;
    return `Count ${p.hold.guardName} at ${p.hold.bName}?`;
  };
  const descriptionOf = (p: Pending) => {
    if (p.action === 'close') return 'It has already sorted itself out. This takes it off the list.';
    return p.action === 'keep' ? closedHoldKeepText(p.hold) : closedHoldCountText(p.hold);
  };

  return (
    <div>
      <p className="text-sm text-amber-900">
        A site&apos;s report named a guard whose time that day belongs to another site with a closed payroll. The guard stays paid at that site until you decide. Keep them there, or count them at the site that reported them.
      </p>
      {failed && <p className="mt-2 text-sm text-rose-700">The list could not be loaded. Reload the page to try again.</p>}
      <ul className="mt-3 space-y-3">
        {holds.map(h => (
          <li key={h.id} className="rounded-md border border-amber-200 bg-white p-3 text-sm">
            <div className="font-medium">{h.guardName} <span className="font-normal text-muted-foreground">· <PhtDate ymd={h.workDate} /></span></div>
            {body(h)}
          </li>
        ))}
      </ul>
      <ConfirmActionDialog
        open={pending !== null}
        onOpenChange={(o) => { if (!o && !busy) setPending(null); }}
        title={pending ? titleOf(pending) : ''}
        description={pending ? descriptionOf(pending) : ''}
        confirmLabel={pending ? (pending.action === 'close' ? 'Close' : 'Confirm') : 'Confirm'}
        pendingLabel="Saving…"
        pending={busy}
        onConfirm={() => { if (pending) void run(pending); }}
      />
    </div>
  );
}
