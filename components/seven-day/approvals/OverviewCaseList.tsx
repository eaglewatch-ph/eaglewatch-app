'use client'

// The read-only lists (no reason, returned, approved, rejected), grouped by SA, as cards or a table by the page's layout. Each case opens on its
// client's 7th-Day Duty tab.
import { useState } from 'react'
import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { ListCard } from '@/components/ui/list-card'
import { StatusChip } from '@/components/ui/status-chip'
import type { OverviewCase, OverviewStatus } from '@/lib/seven-day/overview'
import { REASON_PRESET_LABELS } from '@/lib/seven-day/presets'
import type { PageLayout } from '@/lib/ui/page-layout'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { NAME_COL, PIN_LEFT, PIN_RIGHT, PinnedTable } from '../case-list/PinnedTable'
import { CLIENT_LABELS, STATUS_TONE } from '../helpers'
import type { SaGroup } from './model'

const PER_SA = 25
const STATUS_WORDS: Record<OverviewStatus, string> = { pending_sa: 'No reason yet', returned: 'Returned', approved: 'Approved', rejected: 'Rejected' }

const caseHref = (c: OverviewCase) => `/dashboard/reports/securityassistant/${c.client}/seven-day-duty?case=${c.dutyId}`
const reasonText = (c: OverviewCase) => c.reasons.map((r) => REASON_PRESET_LABELS[r]).join(', ') || 'No reason yet'
const sitesOf = (c: OverviewCase) => c.sites.filter((s) => c.days.some((d) => d.siteId === s.id)).map((s) => s.name).join(', ')
const Dates = ({ c }: { c: OverviewCase }) => <span className="flex flex-wrap gap-x-2">{c.days.map((d) => <PhtDate key={d.id} ymd={d.workDate} />)}</span>

export function OverviewCaseList({ layout, groups, status }: { layout: PageLayout; groups: SaGroup<OverviewCase>[]; status: OverviewStatus }) {
  return (
    <section aria-label={`${STATUS_WORDS[status]} cases`} className="space-y-4">
      <h2 className="text-base font-semibold">{STATUS_WORDS[status]}</h2>
      {groups.map((g) => <SaCases key={`${status}:${g.sa?.id ?? 'all'}`} layout={layout} group={g} status={status} />)}
    </section>
  )
}

function SaCases({ layout, group, status }: { layout: PageLayout; group: SaGroup<OverviewCase>; status: OverviewStatus }) {
  const [all, setAll] = useState(false)
  const shown = all ? group.items : group.items.slice(0, PER_SA)
  const chip = <StatusChip tone={STATUS_TONE[status]}>{STATUS_WORDS[status]}</StatusChip>
  return (
    <div className="space-y-2">
      {group.sa && <h3 className="text-sm font-semibold">{group.sa.name}</h3>}
      {layout === 'laptop' ? (
        <PinnedTable
          label={group.sa ? `Cases of ${group.sa.name}` : 'Cases'}
          head={(
            <>
              <th scope="col" className={cn(PIN_LEFT, NAME_COL, 'p-2 font-medium')}>Guard</th>
              {['Site and dates', 'Reason', 'Status'].map((h) => <th key={h} scope="col" className="p-2 font-medium">{h}</th>)}
              <th scope="col" className={cn(PIN_RIGHT, 'w-24 p-2 font-medium')}>Case</th>
            </>
          )}
        >
          <tbody>
            {shown.map((c) => (
              <tr key={c.key} data-case={c.key} className="border-b bg-card align-top last:border-0">
                <th scope="row" className={cn(PIN_LEFT, 'break-words p-2 text-left font-normal')}>
                  <p className="font-medium">{c.guardName}</p>
                  <p className="text-xs text-muted-foreground">{[c.guardCode, CLIENT_LABELS[c.client]].filter(Boolean).join(' · ')}</p>
                </th>
                <td className="break-words p-2"><p>{sitesOf(c)}</p><Dates c={c} /></td>
                <td className="break-words p-2">{reasonText(c)}</td>
                <td className="p-2">{chip}</td>
                <td className={cn(PIN_RIGHT, 'p-2')}><Link href={caseHref(c)} className={`${TAP_MD} inline-flex items-center text-link underline`}>Open case</Link></td>
              </tr>
            ))}
          </tbody>
        </PinnedTable>
      ) : (
        <ul className="max-w-2xl space-y-2">
          {shown.map((c) => (
            <li key={c.key}>
              <ListCard
                name={c.guardName}
                code={[c.guardCode, CLIENT_LABELS[c.client]].filter(Boolean).join(' · ')}
                chips={[chip]}
                fact={<><Dates c={c} /><p>{sitesOf(c)}</p><p>{reasonText(c)}</p></>}
                mainAction={<Button asChild variant="outline" className={TAP_ALWAYS}><Link href={caseHref(c)}>Open case</Link></Button>}
                details={[]}
              />
            </li>
          ))}
        </ul>
      )}
      {group.items.length > PER_SA && (
        <Button type="button" variant="outline" className={TAP_MD} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${group.items.length}`}
        </Button>
      )}
    </div>
  )
}
