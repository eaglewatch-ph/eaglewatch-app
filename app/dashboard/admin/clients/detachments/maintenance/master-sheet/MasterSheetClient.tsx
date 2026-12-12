'use client'

import { useState } from 'react'
import { OctagonAlert, TriangleAlert } from 'lucide-react'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import type { MsListTab, MsShow, MsTab } from '@/lib/master-sheet/page-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addSite, applyImport, confirmPairs, previewImport, checkNow, skipSheetRow, unpair, markAutoPairsChecked, unmarkAutoPairsChecked } from './actions'
import AutoPairsTab from './AutoPairsTab'
import DifferencesSection, { type DifferencesProps } from './DifferencesSection'
import EmptyList from './EmptyList'
import ImportSection from './ImportSection'
import { ListPagination, ListSearch } from './ListControls'
import MasterSheetTabs from './MasterSheetTabs'
import PairedTab from './PairedTab'
import type { AutoPairedLink, AutoPairRef, PairingSuggestion, SettledLink } from './pairing-types'
import ToPairTab from './ToPairTab'

export type RunSummary = { startedAt: string; finishedAt: string | null; outcome: 'running' | 'ok' | 'failed'; error: string | null; errorKind: string | null }

export type MasterSheetClientProps = {
  canEdit: boolean
  lastRun: RunSummary | null
  lastOk: RunSummary | null
  /** The tab the URL names; only its list below is non-empty, and only ONE page of it. */
  tab: MsTab
  /** How many rows each list tab holds in all (unfiltered). */
  counts: Record<MsListTab, number>
  /** The active tab's paging: the (clamped) page, the page size, the rows that match the search and filters, and the search text. */
  page: { page: number; perPage: number; total: number; q: string }
  suggestions: PairingSuggestion[]
  /** Every exact suggestion on every page: what "Confirm all N exact matches" sends. */
  exactAllPairs: { sheetRowId: string; detachmentId: string }[]
  autoPaired: AutoPairedLink[]
  /** Every unchecked automatic pair on every page: what "Mark all N as checked" sends. */
  autoAllRefs: AutoPairRef[]
  settled: SettledLink[]
  show: MsShow
  blankRowIds: string[]
  duplicateRowIds: string[]
  unreadableStatusRows: string[]
  differences: Pick<DifferencesProps, 'items' | 'latest' | 'lastOk' | 'kind' | 'field' | 'fields'>
}

const NOTHING: Record<MsListTab, string> = {
  pair: 'No unpaired live rows.',
  auto: 'No automatic pairs are waiting for a check.',
  differences: 'No differences: the sheet and the app agree on job specs and status.',
  paired: 'Nothing is paired or skipped yet.',
}

export default function MasterSheetClient(p: MasterSheetClientProps) {
  const refresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  async function readNow() {
    setBusy(true)
    setMessage(null)
    try {
      // checkNow revalidates the page whenever it read the sheet, so its response already carries the new check: no second refresh (#2916).
      const res = await checkNow()
      if ('error' in res) setMessage(res.error)
    } catch (e) {
      setMessage(actionFailureText(e, failedText('Checking the sheet')))
      if (!isSignedOutRejection(e)) await refresh()
    } finally {
      setBusy(false)
    }
  }

  const failed = p.lastRun?.outcome === 'failed'
  const actions = { confirmPairs, skipSheetRow, addSite, unpair, markAutoPairsChecked, unmarkAutoPairsChecked }
  const onDone = () => void refresh()
  const filtered = p.differences.kind !== 'all' || p.differences.field !== 'all' || p.show !== 'all'
  const isList = p.tab !== 'import'
  const empty = isList && p.page.total === 0
  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h1 className="text-xl font-bold md:text-2xl">Master Sheet Check</h1>
            {p.lastRun ? (
              <p className="text-xs text-muted-foreground">
                Last read <PhtDateTime value={p.lastRun.startedAt} preset="medium" /> · {p.lastRun.outcome === 'ok' ? 'ok' : p.lastRun.outcome === 'running' ? 'running' : 'failed'}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">The sheet has not been read yet.</p>
            )}
          </div>
          {p.canEdit && (
            <Button type="button" onClick={() => void readNow()} disabled={busy} className={cn(TAP_MD, 'w-full md:min-h-9 md:w-auto')}>
              {busy ? 'Checking…' : 'Check now'}
            </Button>
          )}
        </div>
        <p className="max-w-3xl text-sm">Every morning at 6:00 AM the app reads the master sheet. Pair each sheet row with its app detachment once; after that, anything that differs shows under Differences.</p>
        {message && <p role="status" className="text-sm">{message}</p>}
      </header>
      {failed && (
        <Alert variant="destructive" className="text-red-800">
          <OctagonAlert aria-hidden="true" />
          <div className="col-start-2 space-y-1">
            <p>The last read failed{p.lastRun?.error ? ` — ${p.lastRun.error}` : ''}{p.lastRun?.errorKind ? ` (reason: ${p.lastRun.errorKind})` : ''}.</p>
            {p.lastOk && <p>Last successful read: <PhtDateTime value={p.lastOk.startedAt} preset="medium" /> (the lists below come from it)</p>}
            {/* A failed read marks its check failed too, so this is the only place that dates the Differences results. */}
            {p.differences.lastOk && p.differences.lastOk.startedAt !== p.lastOk?.startedAt && <p>Differences last compared: <PhtDateTime value={p.differences.lastOk.startedAt} preset="medium" /></p>}
          </div>
        </Alert>
      )}
      {/* A read that worked but whose differences could not be published leaves "Last read … ok": say so on every tab, not only under Differences. */}
      {!failed && p.differences.latest?.outcome === 'failed' && (
        <Alert variant="destructive" className="text-red-800">
          <OctagonAlert aria-hidden="true" />
          <div className="col-start-2">
            The last check failed{p.differences.latest.error ? `: ${p.differences.latest.error}` : ''}{p.differences.latest.errorKind ? ` (reason: ${p.differences.latest.errorKind})` : ''}.{' '}
            {p.differences.lastOk ? <>Showing the last successful check, <PhtDate instant={p.differences.lastOk.startedAt} />.</> : null}
          </div>
        </Alert>
      )}
      {(p.blankRowIds.length > 0 || p.duplicateRowIds.length > 0 || p.unreadableStatusRows.length > 0) && (
        <Alert className="border-amber-300 bg-amber-50 text-amber-900">
          <TriangleAlert aria-hidden="true" />
          <div className="col-start-2 space-y-1">
            <h2 className="font-medium">Rows the sheet must fix</h2>
            {p.blankRowIds.length > 0 && <p>No Row ID: {p.blankRowIds.join(', ')}</p>}
            {p.duplicateRowIds.length > 0 && <p>Row ID repeated: {p.duplicateRowIds.join(', ')}</p>}
            {p.unreadableStatusRows.length > 0 && <p>Status missing or not recognised: {p.unreadableStatusRows.join(', ')}</p>}
          </div>
        </Alert>
      )}
      <MasterSheetTabs tab={p.tab} counts={p.counts}>
        {isList && <ListSearch key={p.tab} tab={p.tab} q={p.page.q} />}
        {p.tab === 'pair' && !empty && <ToPairTab canEdit={p.canEdit} suggestions={p.suggestions} exactAllPairs={p.exactAllPairs} actions={actions} onDone={onDone} />}
        {p.tab === 'auto' && !empty && <AutoPairsTab canEdit={p.canEdit} autoPaired={p.autoPaired} autoAllRefs={p.autoAllRefs} actions={actions} onDone={onDone} />}
        {p.tab === 'differences' && <DifferencesSection canEdit={p.canEdit} {...p.differences} />}
        {p.tab === 'paired' && <PairedTab canEdit={p.canEdit} settled={p.settled} show={p.show} actions={actions} onDone={onDone} />}
        {empty && (p.tab !== 'differences' || p.differences.lastOk !== null || p.page.q !== '' || filtered) && <EmptyList nothing={NOTHING[p.tab as MsListTab]} q={p.page.q} filtered={filtered} />}
        {isList && !empty && <ListPagination page={p.page.page} perPage={p.page.perPage} total={p.page.total} />}
        {/* Kept mounted (hidden off its tab) so a preview and its ticks survive a look at another tab. */}
        <div hidden={p.tab !== 'import'}><ImportSection canEdit={p.canEdit} actions={{ previewImport, applyImport }} onDone={onDone} /></div>
      </MasterSheetTabs>
    </div>
  )
}
