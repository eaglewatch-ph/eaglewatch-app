'use client';

// The office queue on the DAR dashboard: three tabs over the time-record questions only the office can settle.
//   "Guards on two reports (n)"  two sites tried to claim a guard for the same day (DarClaimClashes)
//   "Held: closed payroll (n)"   a report would have overwritten a closed-payroll time record at another site (DarClosedCellHolds)
//   "History"                    every earlier source flip, read-only (DarSourceConflictHistory, rendered by the page and passed in)
// The first two tabs exist only while they have rows (or their list failed to load); History is there for every viewer who passes the page gate. The page
// opens on the History tab when the URL carries a hist_ filter, otherwise on the first tab with rows; with no clash and no hold NO tab is open and History
// is a link (`historyHref`, it sets a hist_ param) so the page loads History only when asked. A failing list shows its own message and never blanks the
// other tabs.
import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { TAP_MD } from '@/lib/ui/tap-target';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { OpenClaimClash, ClashDayEntry } from '@/lib/dar/claim-clashes';
import type { OpenClosedHold } from '@/lib/dar/closed-cell-holds';
import { DarClaimClashes } from './DarClaimClashes';
import { DarClosedCellHolds } from './DarClosedCellHolds';

type TabKey = 'clashes' | 'holds' | 'history';

export function DarOfficeQueue({ canEdit, clashes, clashesFailed, clashTimeRecordHrefs, dayEntries, dayEntriesFailed, holds, holdsFailed, holdTimeRecordHrefs, history, historyHref = null, historyDenied = false, openOnHistory = false }: {
  canEdit: boolean;
  clashes: OpenClaimClash[];
  clashesFailed: boolean;
  clashTimeRecordHrefs: Record<string, string>;
  dayEntries: Record<string, ClashDayEntry[]>;
  dayEntriesFailed: boolean;
  holds: OpenClosedHold[];
  holdsFailed: boolean;
  holdTimeRecordHrefs: Record<string, string>;
  /** The History tab's body (server-rendered by the page); null while History has not been asked for. */
  history: ReactNode;
  /** Set while History is not loaded: its tab is then a link to the page with a hist_ param (the page loads History for that URL). */
  historyHref?: string | null;
  /** The viewer has no Manhour view: the History tab is left out. */
  historyDenied?: boolean;
  openOnHistory?: boolean;
}) {
  const showClashes = clashes.length > 0 || clashesFailed;
  const showHolds = holds.length > 0 || holdsFailed;
  const showHistory = !historyDenied;
  // No clash and no hold: nothing is open (History is a link, or opened by a hist_ param).
  const first: TabKey | null = openOnHistory && showHistory ? 'history'
    : showClashes ? 'clashes' : showHolds ? 'holds' : null;
  const [picked, setTab] = useState<TabKey | null>(first);
  // The History link navigates to a hist_ URL on the same mounted page (client state survives): when openOnHistory turns on, switch to History.
  const [wasOnHistory, setWasOnHistory] = useState(openOnHistory);
  if (openOnHistory !== wasOnHistory) {
    setWasOnHistory(openOnHistory);
    if (openOnHistory) setTab('history');
  }
  // The last row of a tab being sorted removes the tab on the refresh: fall back to the first one left.
  const historyIsLink = historyHref !== null && !openOnHistory;
  const shown: Record<TabKey, boolean> = { clashes: showClashes, holds: showHolds, history: showHistory && !historyIsLink };
  const tab: TabKey | null = picked && shown[picked] ? picked : first;

  if (!showClashes && !showHolds && !showHistory) return null;

  return (
    <section aria-labelledby="office-queue-title" className="mb-6 rounded-lg border border-amber-300 bg-amber-50 p-4">
      <h2 id="office-queue-title" className="text-base font-semibold text-amber-950">Time records for the office</h2>
      <Tabs value={tab ?? ''} onValueChange={v => setTab(v as TabKey)} className="mt-2">
        <TabsList>
          {showClashes && <TabsTrigger value="clashes">Guards on two reports ({clashes.length})</TabsTrigger>}
          {showHolds && <TabsTrigger value="holds">Held: closed payroll ({holds.length})</TabsTrigger>}
          {showHistory && (historyIsLink
            ? <Link href={historyHref!} className={`${TAP_MD} relative inline-flex flex-1 items-center justify-center rounded-md border border-transparent px-2 py-1 text-sm font-medium whitespace-nowrap text-foreground/60 hover:text-foreground`}>History</Link>
            : <TabsTrigger value="history">History</TabsTrigger>)}
        </TabsList>
        {showClashes && (
          <TabsContent value="clashes">
            <DarClaimClashes embedded clashes={clashes} canEdit={canEdit} failed={clashesFailed} timeRecordHrefs={clashTimeRecordHrefs} dayEntries={dayEntries} dayEntriesFailed={dayEntriesFailed} />
          </TabsContent>
        )}
        {showHolds && (
          <TabsContent value="holds">
            <DarClosedCellHolds holds={holds} canEdit={canEdit} failed={holdsFailed} timeRecordHrefs={holdTimeRecordHrefs} />
          </TabsContent>
        )}
        {showHistory && !historyIsLink && <TabsContent value="history">{history}</TabsContent>}
      </Tabs>
    </section>
  );
}
