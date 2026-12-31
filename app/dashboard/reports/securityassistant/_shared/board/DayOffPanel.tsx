// The confirmed day-off list under the board, with each guard's last Start and End.
import { Panel } from '@/components/ui/panel'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import type { PageLayout } from '@/lib/ui/page-layout'
import type { SAGroup } from '../soundoff-page-data'

const clock = (iso: string) => formatPhtTimeIso(iso).replace(/^0/, '')

function last(filing: { time: string; branchName: string } | null) {
  return filing ? `${filing.branchName}, ${formatPhtDateTime(filing.time, 'monthDay')} ${clock(filing.time)}` : 'None on record'
}

export function DayOffPanel({ groups, date, layout }: { groups: SAGroup[]; date: string; layout: PageLayout }) {
  return (
    <Panel title="Confirmed day-off">
      <p className="mb-3 text-sm text-muted-foreground">{date}</p>
      <div className="space-y-4">
        {groups.map((group) => (
          <div key={group.saKey} className="space-y-2">
            <h3 className="text-sm font-semibold">
              {group.saName}
              <span className="ml-2 text-xs font-normal text-muted-foreground">{group.guards.length} day-off{group.guards.length === 1 ? '' : 's'}</span>
            </h3>
            {layout === 'phone' ? (
              <ul className="space-y-2">
                {group.guards.map((g, i) => (
                  <li key={i} className="border-t pt-2 text-xs">
                    <p className="font-medium">{g.guardName}</p>
                    <p className="text-muted-foreground">{g.detachmentName}, confirmed {clock(g.submittedAt)}</p>
                    <p className="text-muted-foreground">Last Start: {last(g.lastStart)}</p>
                    <p className="text-muted-foreground">Last End: {last(g.lastEnd)}</p>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-muted text-left">
                    <tr>{['Guard', 'Store', 'Time confirmed', 'Last Start of Duty', 'Last End of Duty'].map((h) => <th key={h} scope="col" className="px-3 py-2">{h}</th>)}</tr>
                  </thead>
                  <tbody>
                    {group.guards.map((g, i) => (
                      <tr key={i} className="border-t">
                        <td className="px-3 py-2 font-medium">{g.guardName}</td>
                        <td className="px-3 py-2">{g.detachmentName}</td>
                        <td className="whitespace-nowrap px-3 py-2">{clock(g.submittedAt)}</td>
                        <td className="px-3 py-2">{last(g.lastStart)}</td>
                        <td className="px-3 py-2">{last(g.lastEnd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))}
      </div>
    </Panel>
  )
}
