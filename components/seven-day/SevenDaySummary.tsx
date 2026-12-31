'use client'

// The 7th-Day Duty monthly summary: the month picker and Excel download, the sites that keep running out of relievers, four breakdowns of the month's
// cases (each row beside the month before) and the list a count opens. Every count and its list come from the same bucket of summarizeSevenDay, so
// they cannot disagree.
import { useMemo, useOptimistic, useState, useTransition } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import ChasePackButton from '@/app/dashboard/admin/deployment/expiring-files/ChasePackButton'
import { Button, buttonVariants } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import { monthLabel } from '@/lib/ai-grammar/coaching-view'
import { REASON_PRESET_LABELS, reasonLabel } from '@/lib/seven-day/presets'
import {
  NO_SA, changeText, compareSevenDay, comparisonNotes, longMonth, monthName, shareText, shortMonth, summarizeSevenDay,
  type ComparedBucket, type PreviousMonth, type SevenDayComparison, type SummaryBucket, type SummaryCase, type SummaryOutcome,
} from '@/lib/seven-day/summary'
import { SEVEN_DAY_STATUS_LABELS, type SevenDayClientKind } from '@/lib/seven-day/types'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { STATUS_TONE } from './helpers'

type Dimension = 'decision' | 'reason' | 'asked' | 'site' | 'sa' | 'relievers'
const TOP = 10

const outcomeLabel = (o: SummaryOutcome) => (o === 'mixed' ? 'Mixed' : SEVEN_DAY_STATUS_LABELS[o])
/** A row's name where it stands alone (a button, the drawer's title): "Yes" alone says nothing. */
const rowName = (dimension: Dimension, label: string) => (dimension === 'asked' ? `Asked for a reliever: ${label}` : label)

export function SevenDaySummary({ clientKind, month, months, cases, previous, currentMonth, floor, canBorrow }: {
  clientKind: SevenDayClientKind
  month: string
  months: string[]
  /** Null = the read failed. */
  cases: SummaryCase[] | null
  previous: PreviousMonth
  /** The PHT month today, from the server. */
  currentMonth: string
  /** The feature's floor date: counting started on it. */
  floor: string | null
  /** May file a movement (an admin who may edit Deployment): decided on the server. */
  canBorrow: boolean
}) {
  const router = useRouter()
  const pathname = usePathname()
  const [pending, startTransition] = useTransition()
  const [picked, setPicked] = useOptimistic(month)
  const [open, setOpen] = useState<{ dimension: Dimension; key: string } | null>(null)
  const counts = useMemo(() => compareSevenDay(summarizeSevenDay(cases ?? []), previous.state === 'loaded' ? summarizeSevenDay(previous.cases) : null), [cases, previous])
  const bucket = open ? counts[open.dimension].find((b) => b.key === open.key) : undefined
  const before = previous.state === 'loaded' ? previous.month : null
  const askedTotal = counts.asked.reduce((n, b) => n + b.cases.length, 0)
  // Nothing in either month: the one sentence says it all.
  const nothing = cases?.length === 0 && !counts.previousTotal

  function pick(next: string) {
    startTransition(() => {
      setPicked(next)
      router.push(`${pathname}?month=${next}`)
    })
  }

  // `top` = the long lists (site, SA) show this many rows until "Show all"; the other cards have a fixed set, all shown. `total` = what the shares are of.
  const card = (dimension: Dimension, title: string, { note, top, total = counts.total }: { note?: string; top?: TopRows; total?: number } = {}) => (
    <Breakdown title={title} note={note} top={top} month={month} before={before} buckets={counts[dimension]} total={total} name={(label) => rowName(dimension, label)} onOpen={(key) => setOpen({ dimension, key })} />
  )

  return (
    <div className="space-y-4" aria-busy={pending}>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex flex-wrap items-center gap-2 text-sm font-medium">
          Month
          <select value={picked} onChange={(e) => pick(e.target.value)} className={`${TAP_SELECT_MD} rounded-lg border bg-background px-3 py-2 text-base md:text-sm`}>
            {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
        </label>
        {/* Off while another month is on its way, and remounted per month (which drops a download in flight): the file is the month on screen. */}
        {cases !== null && (
          <ChasePackButton
            key={month} kind="xlsx" disabled={pending} className={buttonVariants({ variant: 'outline' })}
            href={`/dashboard/reports/securityassistant/${clientKind}/seven-day-duty/summary/xlsx?month=${month}`}
            label="Download Excel" title={`Download ${longMonth(month)} as an Excel file`}
            fallbackFilename={`7th-day-duty-summary-${clientKind}-${month}.xlsx`} noun="Excel file" busyHint="Building the Excel file. Keep this tab open."
          />
        )}
      </div>
      <p className="text-sm text-muted-foreground">Counts cases, not days: one reason from the SA counts once, even when it covers several days. Voided days are left out.</p>

      {cases === null ? <LoadFailedAlert what="the 7th-day duty summary" /> : (
        <>
          <p className="text-sm font-semibold">
            {cases.length === 0 ? `No 7th-day duties in ${longMonth(month)}.` : `${counts.total === 1 ? '1 case' : `${counts.total} cases`} in ${longMonth(month)}.`}
            {before && !nothing && counts.previousTotal !== null && ` ${longMonth(before)}: ${counts.previousTotal} (${changeText(counts.total, counts.previousTotal)}).`}
          </p>
          {previous.state === 'failed' && <LoadFailedAlert what={`the 7th-day duty summary for ${longMonth(previous.month)}, the month before`} />}
          {previous.state !== 'failed' && !(before && nothing) && comparisonNotes({ month, currentMonth, floor, previous }).map((note) => (
            <p key={note} className="text-sm text-muted-foreground">{note}</p>
          ))}
          {!nothing && (
            <>
              {counts.relievers.length > 0 && <ShortSites sites={counts.relievers} before={before} canBorrow={canBorrow} onOpen={(key) => setOpen({ dimension: 'relievers', key })} />}
              <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
                {card('decision', 'Decision')}
                {card('reason', 'Reason')}
                {card('site', 'Site', { top: { rows: TOP, one: 'site', many: 'sites' }, note: 'A case with days at two sites counts once at each.' })}
                {card('sa', 'Security Assistant', { top: { rows: TOP, one: 'Security Assistant', many: 'Security Assistants' }, note: 'The site’s current SA. A case counts once for each SA of its sites.' })}
                {counts.asked.some((b) => b.cases.length > 0 || b.previous) && card('asked', 'Asked for a reliever?', {
                  total: askedTotal, note: `Only cases with “${REASON_PRESET_LABELS.no_reliever}”. Cases filed before the form asked have no answer.`,
                })}
              </div>
            </>
          )}
        </>
      )}

      {open && bucket && <CasesDrawer clientKind={clientKind} month={month} title={rowName(open.dimension, bucket.label)} bucket={bucket} onClose={() => setOpen(null)} />}
    </div>
  )
}

type TopRows = { rows: number; one: string; many: string }

function Breakdown({ title, note, top, month, before, buckets, total, name, onOpen }: {
  title: string
  note?: string
  top?: TopRows
  month: string
  /** The month before, when there is one to compare with. */
  before: string | null
  buckets: ComparedBucket[]
  total: number
  name: (label: string) => string
  onOpen: (key: string) => void
}) {
  const [all, setAll] = useState(false)
  const shown = top && !all ? buckets.slice(0, top.rows) : buckets
  // Rows with none this month sit last: say they exist while any of them is behind "Show all".
  const gone = buckets.filter((b) => b.cases.length === 0 && b.previous && b.key !== NO_SA.id)
  const hidden = gone.some((b) => !shown.includes(b))
  return (
    <Panel title={title} className="min-w-0">
      {note && <p className="mb-2 text-xs text-muted-foreground">{note}</p>}
      <table aria-label={title} className="w-full table-fixed text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            <th scope="col" className="py-1 pr-2 font-medium">{title}</th>
            <th scope="col" className={`${before ? 'w-14 sm:w-16' : 'w-16'} py-1 text-right font-medium`}>Cases</th>
            {before && <th scope="col" className="w-16 py-1 pl-2 text-right font-medium sm:w-20">{shortMonth(before)}</th>}
            <th scope="col" className={`${before ? 'w-14 pl-2 sm:w-32 sm:pl-3' : 'w-20 pl-3 sm:w-32'} py-1 font-medium`}>Share</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((b) => (
            <tr key={b.key} className="border-b last:border-0">
              <th scope="row" className="break-words py-1 pr-2 text-left font-normal">{b.label}</th>
              <td className="py-1 text-right tabular-nums">
                {b.cases.length === 0 ? <span className="px-3">0</span> : (
                  <Button type="button" variant="outline" size="sm" className={TAP_ICON_MD} aria-label={`${b.cases.length}, show the cases: ${name(b.label)}`} onClick={() => onOpen(b.key)}>
                    {b.cases.length}
                  </Button>
                )}
              </td>
              {before && b.previous !== null && (
                <td className="py-1 pl-2 text-right tabular-nums">
                  {b.previous}
                  <span className="block text-xs text-muted-foreground">{changeText(b.cases.length, b.previous)}</span>
                </td>
              )}
              <td className={`py-1 ${before ? 'pl-2 sm:pl-3' : 'pl-3'}`}>
                <span className="text-xs tabular-nums">{shareText(b.cases.length, total)}</span>
                <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className="h-full bg-primary" style={{ width: `${total ? (b.cases.length / total) * 100 : 0}%` }} />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {top && before && hidden && (
        <p className="mt-2 text-xs text-muted-foreground">
          {gone.length === 1 ? `1 ${top.one}` : `${gone.length} ${top.many}`} had cases in {monthName(before)} and none in {monthName(month)}.
        </p>
      )}
      {top && buckets.length > top.rows && (
        <Button type="button" variant="outline" className={`mt-2 ${TAP_MD}`} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? `Show top ${top.rows}` : `Show all ${buckets.length}`}
        </Button>
      )}
    </Panel>
  )
}

/** "asked in 3, did not ask in 1, no answer in 1", without the zero parts. */
const askedWords = (s: SevenDayComparison['relievers'][number]) =>
  [s.asked && `asked in ${s.asked}`, s.notAsked && `did not ask in ${s.notAsked}`, s.noAnswer && `no answer in ${s.noAnswer}`].filter(Boolean).join(', ')

// A list, not a table: on a phone the count, the guards and the button wrap under a long site name.
function ShortSites({ sites, before, canBorrow, onOpen }: { sites: SevenDayComparison['relievers']; before: string | null; canBorrow: boolean; onOpen: (key: string) => void }) {
  const [all, setAll] = useState(false)
  const title = 'Sites that keep running out of relievers'
  return (
    <Panel title={title}>
      <p className="mb-2 text-xs text-muted-foreground">Two or more cases this month with “{REASON_PRESET_LABELS.no_reliever}”. A case with days at two sites counts at each.</p>
      <ul aria-label={title} className="text-sm">
        {(all ? sites : sites.slice(0, TOP)).map((s) => (
          <li key={s.key} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b py-2 last:border-0">
            <span className="min-w-0 flex-1 basis-48 break-words">{s.label}</span>
            <Button type="button" variant="outline" size="sm" className={TAP_ICON_MD} aria-label={`${s.cases.length} cases, show them: ${s.label}`} onClick={() => onOpen(s.key)}>
              {s.cases.length} cases
            </Button>
            {before && s.previous !== null && <span className="tabular-nums text-muted-foreground">({monthName(before)}: {s.previous}, {changeText(s.cases.length, s.previous)})</span>}
            <span className="tabular-nums text-muted-foreground">{s.guards === 1 ? '1 guard' : `${s.guards} guards`}</span>
            <span className="tabular-nums text-muted-foreground">{askedWords(s)}</span>
            {canBorrow && s.open && <BorrowButton siteId={s.key} siteName={s.label} />}
          </li>
        ))}
      </ul>
      {sites.length > TOP && (
        <Button type="button" variant="outline" className={`mt-2 ${TAP_MD}`} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? `Show top ${TOP}` : `Show all ${sites.length}`}
        </Button>
      )}
    </Panel>
  )
}

// Opens the quick-file Borrowed form with the site filled in; the person picks the guard and sends it. Nothing is filed from here.
function BorrowButton({ siteId, siteName }: { siteId: string; siteName: string }) {
  const quickFile = useQuickFile()
  return (
    <Button
      type="button" size="sm" variant="outline" className={TAP_MD} aria-label={`Borrow a guard for ${siteName}`}
      onClick={() => quickFile.open({
        kind: 'movement', lockKind: true, audience: 'admin', scope: { mode: 'admin' },
        prefillType: 'on_duty_borrowed', prefillInitial: { borrowed_to_detachment_id: siteId },
      })}
    >
      Borrow a guard
    </Button>
  )
}

function CasesDrawer({ clientKind, month, title, bucket, onClose }: { clientKind: SevenDayClientKind; month: string; title: string; bucket: SummaryBucket; onClose: () => void }) {
  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose() }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader className="pr-16">
          <SheetTitle className="break-words">{title}</SheetTitle>
          <SheetDescription>{bucket.cases.length === 1 ? '1 case' : `${bucket.cases.length} cases`} in {monthLabel(month)}.</SheetDescription>
        </SheetHeader>
        <ul className="space-y-3 px-4 pb-6">
          {bucket.cases.map((c) => (
            <li key={c.key} className="space-y-1 break-words rounded-md border p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{c.guardName}</span>
                {c.guardCode && <span className="text-muted-foreground">{c.guardCode}</span>}
                <StatusChip tone={c.outcome === 'mixed' ? 'neutral' : STATUS_TONE[c.outcome]}>{outcomeLabel(c.outcome)}</StatusChip>
              </div>
              <p className="flex flex-wrap gap-x-2">{c.dates.map((d) => <PhtDate key={d} ymd={d} />)}</p>
              <p className="text-muted-foreground">{c.sites.map((s) => s.name).join(', ')}</p>
              <p>{c.reason ? reasonLabel(c.reason, c.relieverAsked) : 'No reason yet'}</p>
              <Link href={`/dashboard/reports/securityassistant/${clientKind}/seven-day-duty?case=${c.dutyId}`} className={`${TAP_MD} inline-flex items-center text-link underline`}>
                Open case
              </Link>
            </li>
          ))}
        </ul>
      </SheetContent>
    </Sheet>
  )
}
