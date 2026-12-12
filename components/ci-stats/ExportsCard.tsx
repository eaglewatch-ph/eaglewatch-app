import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'

export function ExportsCard({ exportHref, rowCount, showTable, onToggleTable }: { exportHref: (f: 'json' | 'csv' | 'md', opts?: { cmp?: boolean }) => string; rowCount: number; showTable: boolean; onToggleTable: (id: string) => void }) {
  // FOUR items, one array. "Both periods" used to be a hand-written fourth <li> outside
  // `items`, so the card announced "3 exports available" beside four links and the count
  // could not be kept honest by construction.
  const items = [
    { key: 'json', name: 'summary.json', href: exportHref('json'), desc: 'Every figure on this page, with the current filters.' },
    { key: 'csv', name: 'incidents.csv', href: exportHref('csv'), desc: `One row per incident, ${rowCount.toLocaleString('en-PH')} rows.` },
    { key: 'md', name: 'summary.md', href: exportHref('md'), desc: 'The summary text, ready to paste.' },
    { key: 'cmp', name: 'Both periods', href: exportHref('json', { cmp: true }), desc: 'Both periods (current and previous) in one file.' },
  ]
  // NO table twin on purpose. ChartCard replaces `children` ENTIRELY in table mode and a
  // twin's cells are plain strings, so offering one here removed every download link from
  // the only card whose whole content IS download links — pressing "Show as table" made
  // the exports unreachable. A card that is already a two-column list of file + contents
  // has no second reading to offer; the toggle only renders when a `table` is passed, so
  // omitting it removes the button as well.
  return (
    <ChartCard id="exports" title="Exports" tag="internal" showTable={showTable} onToggleTable={onToggleTable} summary={`${items.length} exports available for the current filters.`}>
      <div className="grid gap-3">
        <ul className="grid gap-1.5 text-sm">
          {items.map((i, n) => (
            <li key={i.key} className={`flex items-center justify-between gap-3 ${n === items.length - 1 ? 'border-t border-gray-100 pt-1.5' : ''}`}>
              <span className="text-gray-700">{i.desc}</span>
              <a href={i.href} className={`${TAP_MD} inline-flex shrink-0 items-center font-medium text-blue-700 hover:underline`}>{i.name}</a>
            </li>
          ))}
        </ul>
        <p className="text-xs text-gray-500">Every export carries the filters this page is on, including the drill you last opened. An SA&apos;s export is scoped the same way the page is — their own incidents, never the org total.</p>
        <p className="text-xs text-gray-500">To export a narrower set, drill into a chart and use &quot;Export these rows&quot; in the panel.</p>
      </div>
    </ChartCard>
  )
}
