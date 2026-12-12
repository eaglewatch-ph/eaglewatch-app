'use client';

// "Guards on two reports" — the office list of guards two sites tried to claim for the same day. The database lets only ONE site's
// signed line count a guard per day; the other site's save was refused and landed here. Count at A keeps things as they are; Count at B
// records the office's decision and tells B's supervisor to submit: A keeps the hours until B's report is filed with the guard, and the
// database moves them in that same save. Pending rows wait for B; a closed payroll needs "Allow the move"; a hand-corrected time record
// stays on the list until someone presses Done. Buttons only for an admin who can EDIT Manhour (canEdit).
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
import type { OpenClaimClash, ClashDayEntry } from '@/lib/dar/claim-clashes';
import { DAR_STATUS_CODES, isPresentCode } from '@/lib/dar/status-codes';
import { resolveClaimClash, type ClaimClashAction } from './claim-clash-actions';
import { TAP_MD } from '@/lib/ui/tap-target';
import { PhtDate } from '@/components/datetime/PhtDate';
import { PhtDateTime } from '@/components/datetime/PhtDateTime';

type Pending = { clash: OpenClaimClash; action: ClaimClashAction };

const where = (site: string, post: string | null, shift: string | null) =>
  `${site}${post ? `, ${post}` : ''}${shift ? ` (${shift})` : ''}`;

/** "A", "A and B", "A, B and C". */
const names = (list: string[]) => (list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

/** Every site of the move whose payroll for the day is closed (allowed or not): what the Allow button names and sends. */
const closedSites = (c: OpenClaimClash) => c.moveSites.filter(s => s.closed);
const needsAllow = (c: OpenClaimClash) => c.moveSites.some(s => s.closed && !s.allowed);
const bClosed = (c: OpenClaimClash) => c.moveSites.some(s => s.closed && s.role === 'attempt');

const periodLine = (s: OpenClaimClash['moveSites'][number]) =>
  `${s.siteName}'s payroll for this day is ${s.closed ? (s.allowed ? 'closed (allowed)' : 'closed') : 'open'}.`;

const statusLabel = (code: string) => DAR_STATUS_CODES.find(s => s.code === code)?.label ?? code;

/** The confirm text for Count at A / Keep at A (changes no pay) and for Count at B (records the decision; pay moves when B files). */
export function claimClashConfirmText(c: OpenClaimClash, action: 'holder' | 'attempt'): string {
  const day = formatDatePHT(c.workDate);
  if (action === 'holder') {
    return `${c.guardName} keeps counting at ${c.holderDetachmentName} for ${day}. ${c.attemptDetachmentName}'s report cannot count them: its supervisor should take the guard off that report.`;
  }
  const parts = [
    `${c.guardName} will count at ${c.attemptDetachmentName} for ${day} once ${c.attemptDetachmentName}'s report is submitted with them. Until then ${c.holderDetachmentName} keeps the hours. ${c.attemptDetachmentName}'s supervisor will be told.`,
    ...c.moveSites.map(periodLine),
  ];
  if (c.attemptStatusCode && !isPresentCode(c.attemptStatusCode)) {
    parts.push(`${c.attemptDetachmentName} marked ${c.guardName} ${statusLabel(c.attemptStatusCode)} on its report: if ${c.attemptDetachmentName} files that, ${c.guardName} gets no hours for ${day}.`);
  }
  return parts.join(' ');
}

/** The confirm text for Allow the move: names every closed site, and sends exactly those. */
export function claimClashAllowText(c: OpenClaimClash): string {
  const day = formatDatePHT(c.workDate);
  const sites = names(closedSites(c).map(s => s.siteName));
  const parts = [
    `Allow ${c.guardName}'s hours to move from ${c.holderDetachmentName} to ${c.attemptDetachmentName} for ${day}, although the payroll of ${sites} for that day is closed? It happens when ${c.attemptDetachmentName}'s report is submitted with ${c.guardName} on it.`,
  ];
  if (bClosed(c)) {
    parts.push(`${c.attemptDetachmentName}'s own payroll for that day is closed, so ${c.attemptDetachmentName}'s supervisor can't submit it: an admin has to file ${c.guardName} on ${c.attemptDetachmentName}'s report.`);
  }
  return parts.join(' ');
}

const DAY_STATUS_LABEL: Record<string, string> = { present: 'Present', absent: 'Absent', day_off: 'Day off', leave: 'Leave', holiday: 'Holiday' };

/** The guard's saved time records for the row's day, at every site (read-only): what the office checks before pressing Done. */
function DayEntriesBox({ entries, failed }: { entries: ClashDayEntry[] | undefined; failed: boolean }) {
  return (
    <div className="mt-2 rounded border border-zinc-200 bg-zinc-50 p-2 text-zinc-700" data-testid="clash-day-entries">
      <div className="text-xs font-medium text-zinc-600">Saved time entries for this day</div>
      {failed ? (
        <p className="mt-1 text-rose-700">The saved time entries could not be loaded. Reload the page to try again.</p>
      ) : !entries || entries.length === 0 ? (
        <p className="mt-1">No saved time entries for this day.</p>
      ) : (
        <ul className="mt-1 space-y-0.5">
          {entries.map(e => (
            <li key={e.id}>
              <strong>{e.siteName ?? 'No site'}</strong>: in <PhtDateTime value={e.timeIn} preset="monthDay" />, out <PhtDateTime value={e.timeOut} preset="monthDay" />
              {' · '}{DAY_STATUS_LABEL[e.status] ?? (e.status || 'No status')}
              {e.handEdited && <span className="text-amber-900">{' · '}corrected by hand</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * `timeRecordHrefs`: clash id -> the DMC page (payroll checks) for the kept cell's site and period; the page leaves out viewers without Manhour DMC view and rows it cannot resolve.
 * `dayEntries`: clash id -> the guard's saved time entries for that day at every site; `dayEntriesFailed`: that read failed.
 * `embedded`: rendered inside a tab of DarOfficeQueue, which supplies the heading and the surrounding box.
 * `currentSiteId`: set on one site's own DAR page: its "Open B's report" link is left out when B is that site (the reader is already there),
 * and a line says this site is one of the sites involved. The dashboard leaves it unset.
 */
export function DarClaimClashes({ clashes, canEdit, failed = false, timeRecordHrefs = {}, dayEntries = {}, dayEntriesFailed = false, embedded = false, currentSiteId }: { clashes: OpenClaimClash[]; canEdit: boolean; failed?: boolean; timeRecordHrefs?: Record<string, string>; dayEntries?: Record<string, ClashDayEntry[]>; dayEntriesFailed?: boolean; embedded?: boolean; currentSiteId?: string }) {
  const router = useRouter();
  const safeRefresh = useSafeRefresh();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);

  if (clashes.length === 0 && !failed) return null;

  const run = async (p: Pending) => {
    setBusy(true);
    try {
      const c = p.clash;
      const res = await resolveClaimClash({
        clashId: c.id,
        action: p.action,
        expectedVersion: c.version,
        expectedHolderEntryId: c.holderEntryId,
        expectedClosedSiteIds: p.action === 'allow_closed' ? closedSites(c).map(s => s.siteId) : null,
      });
      setPending(null);
      if ('error' in res) {
        toast.error(res.error);
        if (res.refresh) void safeRefresh();   // the action revalidated nothing: reload the stale list
        return;
      }
      // On B's own DAR page the reader is already on B's report: say to submit this one, with no button to the same page.
      const onB = c.attemptDetachmentId === currentSiteId;
      const open = onB ? 'Submit this report yourself.' : `Open ${res.attemptSiteName}'s report and submit it yourself.`;
      const withLink = (text: string) => onB
        ? toast.success(text)
        : toast.success(text, { action: { label: `Open ${res.attemptSiteName}'s report`, onClick: () => router.push(res.attemptDarHref) } });
      switch (res.resolution) {
        case 'holder_changed':
          toast.error('Another site now counts this guard. The list has been refreshed: check it and choose again.');
          return;
        case 'closed_stale':
        case 'already_filed':
          toast.success('That one had already sorted itself out.');
          return;
        case 'count_at_holder':
          toast.success('Done. The guard keeps counting where they were.');
          return;
        case 'seen':
          toast.success('Done.');
          return;
        case 'allow_closed':
          if (res.unchanged) { toast.success('Already allowed.'); return; }
          if (res.attemptClosed) {
            withLink(`Allowed. ${res.attemptSiteName}'s own payroll for that day is closed, so its supervisor cannot submit. ${open}`);
          } else if (!res.notified) {
            withLink(`Allowed. ${res.attemptSiteName}'s supervisor could not be told. ${open}`);
          } else {
            toast.success(`Allowed. ${res.attemptSiteName}'s report can now move ${c.guardName}.`);
          }
          return;
        default: {
          // count_at_attempt: a recorded decision. The hours stay at A until B files; nobody told = the admin files B's report.
          const text = `Done. ${c.guardName} will count at ${res.attemptSiteName} once ${res.attemptSiteName}'s report is submitted with them. ${c.holderDetachmentName} keeps the hours until then.`;
          if (!res.notified) withLink(`${text} ${res.attemptSiteName}'s supervisor could not be told. ${open}`);
          else toast.success(text);
        }
      }
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'dar-claim-clash:resolve');
      setPending(null);
      toast.error(actionFailureText(e, 'Could not save that choice. Check your connection and try again; it may already be saved.'));
      if (!isSignedOutRejection(e)) void safeRefresh();
    } finally {
      setBusy(false);
    }
  };

  const btn = (label: string, c: OpenClaimClash, action: ClaimClashAction) => (
    <button type="button" className={`rounded border px-3 py-1.5 text-sm ${TAP_MD}`} onClick={() => setPending({ clash: c, action })}>
      {label}
    </button>
  );
  const link = (label: string, href: string) => (
    <Link href={href} className={`rounded border px-3 py-1.5 text-sm ${TAP_MD} inline-flex items-center`}>{label}</Link>
  );
  const darHref = (c: OpenClaimClash) => `/dashboard/admin/manhour/dar/${c.attemptDetachmentId}/${c.workDate}`;
  // On B's own DAR page the link would open the page the reader is on.
  const linkToB = (c: OpenClaimClash, label: string) => (c.attemptDetachmentId === currentSiteId ? null : link(label, darHref(c)));

  const body = (c: OpenClaimClash) => {
    const A = c.holderDetachmentName;
    const B = c.attemptDetachmentName;
    const g = c.guardName;
    if (c.rowKind === 'pending') {
      const closed = closedSites(c);
      return (
        <>
          <div className="mt-1 text-zinc-700">
            The office decided {g} counts at <strong>{B}</strong>. Waiting for {B} to file.
            {c.nobodyCounts
              ? ` ${A} no longer has ${g} on its report. ${B} can file them.`
              : ` ${where(A, c.holderPostName, c.holderShift)} keeps the hours until then.`}
          </div>
          {c.moveSites.length > 0 && (
            <ul className="mt-1 text-zinc-600">
              {c.moveSites.map(s => <li key={s.siteId}>{periodLine(s)}</li>)}
            </ul>
          )}
          {needsAllow(c) && (
            <div className="mt-1 text-amber-900">
              {`The payroll of ${names(closed.map(s => s.siteName))} for this day is closed. ${B}'s report can't move ${g} until you allow it.`}
              {bClosed(c) && ` ${B}'s own payroll is closed, so ${B}'s supervisor can't submit it: an admin has to file ${g} on ${B}'s report.`}
            </div>
          )}
          {closed.length > 0 && !needsAllow(c) && (
            <div className="mt-1 text-emerald-800">
              Allowed{c.closedOkByName ? ` by ${c.closedOkByName}` : ''} although the payroll of {names(closed.map(s => s.siteName))} is closed.
            </div>
          )}
          {canEdit && (
            <div className="mt-2 flex flex-wrap gap-2">
              {btn(`Keep at ${A}`, c, 'holder')}
              {needsAllow(c) && btn('Allow the move', c, 'allow_closed')}
              {linkToB(c, `Open ${B}'s report`)}
            </div>
          )}
        </>
      );
    }
    if (c.rowKind === 'moved_cell_kept') {
      // The kept cell sits at the site the list returns (any site but B), not necessarily the snapshot's A.
      // A cell with no site (its site was deleted) belongs to nobody: never fall back to A.
      const cellSite = c.cellDetachmentName;
      const timeRecordHref = timeRecordHrefs[c.id];
      return (
        <>
          <div className="mt-1 text-zinc-700">
            {g} now counts at <strong>{B}</strong> for <PhtDate ymd={c.workDate} />, but their time record was corrected by hand, so it {cellSite ? <>still shows {cellSite}&apos;s times</> : 'is no longer at any site'}. Check the time record, then press Done.
          </div>
          {canEdit && (
            <div className="mt-2 flex flex-wrap gap-2">
              {timeRecordHref && link("Open the site's payroll checks", timeRecordHref)}
              {btn('Done', c, 'seen')}
            </div>
          )}
        </>
      );
    }
    if (c.rowKind === 'moved_unclaimed') {
      return (
        <>
          <div className="mt-1 text-zinc-700">
            No site counts {g} for <PhtDate ymd={c.workDate} /> now: {B} took them off after the office moved them there. {B} can file them again.
          </div>
          {canEdit && (
            <div className="mt-2 flex flex-wrap gap-2">
              {linkToB(c, `Open ${B}'s report`)}
              {btn('Close', c, 'seen')}
            </div>
          )}
        </>
      );
    }
    // open
    const decidedElsewhere = c.decidedSiteId !== null && c.decidedSiteId !== c.attemptDetachmentId;
    if (c.nobodyCounts) {
      return (
        <>
          <div className="mt-1 text-zinc-700">
            {decidedElsewhere
              ? `No site counts ${g} now, but the office decided they count at ${c.decidedSiteName ?? 'another site'}, so ${B} can't file them.`
              : <>No site counts {g} for <PhtDate ymd={c.workDate} /> now. {B} can file them.</>}
          </div>
          {canEdit && (
            <div className="mt-2 flex flex-wrap gap-2">
              {!decidedElsewhere && linkToB(c, `Open ${B}'s report`)}
              {btn('Close', c, 'holder')}
            </div>
          )}
        </>
      );
    }
    return (
      <>
        <div className="mt-1 text-zinc-700">
          Counts at <strong>{where(A, c.holderPostName, c.holderShift)}</strong>.
          {' '}{B} tried to file them{c.attemptPostName ? ` on ${c.attemptPostName}` : ''}
          {c.attemptedByName ? ` (${c.attemptedByName})` : ''}
          {c.attemptCount > 1 ? `, ${c.attemptCount} times` : ''}.
        </div>
        {c.decidedSiteId && (
          <div className="mt-1 text-zinc-600">
            The office already decided {g} counts at {c.decidedSiteName ?? 'another site'}{c.decidedPending ? ` (waiting for ${c.decidedSiteName ?? 'that site'} to file)` : ''}.
          </div>
        )}
        {c.stillClashing ? (
          canEdit && (
            <div className="mt-2 flex flex-wrap gap-2">
              {btn(`Count at ${A}`, c, 'holder')}
              {btn(`Count at ${B}`, c, 'attempt')}
            </div>
          )
        ) : (
          <div className="mt-2 flex items-center gap-3">
            <span className="text-emerald-800">Already sorted</span>
            {canEdit && btn('Close', c, 'holder')}
          </div>
        )}
      </>
    );
  };

  const titleOf = (p: Pending) => {
    const c = p.clash;
    if (p.action === 'allow_closed') return 'Allow the move?';
    if (p.action === 'seen') return c.rowKind === 'moved_cell_kept' ? 'Mark this time record as checked?' : 'Close this one?';
    if (c.rowKind === 'open' && (c.nobodyCounts || !c.stillClashing)) return 'Close this one?';
    if (c.rowKind === 'pending') return `Keep ${c.guardName} at ${c.holderDetachmentName}?`;
    return `Count ${c.guardName} at ${p.action === 'holder' ? c.holderDetachmentName : c.attemptDetachmentName}?`;
  };
  const descriptionOf = (p: Pending) => {
    const c = p.clash;
    if (p.action === 'allow_closed') return claimClashAllowText(c);
    if (p.action === 'seen') return c.rowKind === 'moved_cell_kept' ? 'This takes it off the list. The time record is not changed.' : 'It has already sorted itself out. This takes it off the list.';
    if (c.rowKind === 'open' && (c.nobodyCounts || !c.stillClashing)) return 'It has already sorted itself out. This takes it off the list.';
    return claimClashConfirmText(c, p.action === 'attempt' ? 'attempt' : 'holder');
  };
  const confirmLabelOf = (p: Pending) => {
    if (p.action === 'allow_closed') return 'Allow';
    if (p.action === 'seen') return p.clash.rowKind === 'moved_cell_kept' ? 'Done' : 'Close';
    if (p.clash.rowKind === 'open' && (p.clash.nobodyCounts || !p.clash.stillClashing)) return 'Close';
    return 'Confirm';
  };

  const Shell = embedded ? 'div' : 'section';
  return (
    <Shell {...(embedded ? {} : { 'aria-labelledby': 'claim-clashes-title', className: 'mb-6 rounded-lg border border-amber-300 bg-amber-50 p-4' })}>
      {!embedded && <h2 id="claim-clashes-title" className="text-base font-semibold text-amber-950">Guards on two reports</h2>}
      <p className={embedded ? 'text-sm text-amber-900' : 'mt-1 text-sm text-amber-900'}>
        A second site tried to file a report for a guard another site already counts for that day. Choose which site the guard counts at. If you choose the other site, the hours move when that site submits its report.
      </p>
      {currentSiteId && clashes.length > 0 && (
        <p className={embedded ? 'text-sm text-amber-900' : 'mt-1 text-sm text-amber-900'}>This report is one of the sites involved for these guards on <PhtDate ymd={clashes[0].workDate} />.</p>
      )}
      {failed && <p className="mt-2 text-sm text-rose-700">The list could not be loaded. Reload the page to try again.</p>}
      <ul className="mt-3 space-y-3">
        {clashes.map(c => (
          <li key={c.id} className="rounded-md border border-amber-200 bg-white p-3 text-sm">
            <div className="font-medium">{c.guardName} <span className="font-normal text-zinc-600">· <PhtDate ymd={c.workDate} /></span></div>
            <DayEntriesBox entries={dayEntries[c.id]} failed={dayEntriesFailed} />
            {body(c)}
          </li>
        ))}
      </ul>
      <ConfirmActionDialog
        open={pending !== null}
        onOpenChange={(o) => { if (!o && !busy) setPending(null); }}
        title={pending ? titleOf(pending) : ''}
        description={pending ? descriptionOf(pending) : ''}
        confirmLabel={pending ? confirmLabelOf(pending) : 'Confirm'}
        pendingLabel="Saving…"
        pending={busy}
        onConfirm={() => { if (pending) void run(pending); }}
      />
    </Shell>
  );
}
