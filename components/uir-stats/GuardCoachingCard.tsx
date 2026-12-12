// Coaching card for one guard (spec §17.4.4 O13, 3c): what the AI most often corrects in their UIRs.
// Pure presentation — the history page's Server Component fetches the data. Staff only: the action
// returns the same empty shape for "denied" and "no data", and an empty shape renders NOTHING.
import { Card, CardContent } from '@/components/ui/card'
import { topWordSwaps } from '@/lib/ai-grammar/word-swaps'
import { categoryRows, isEmptyCoaching, trendRows } from '@/lib/ai-grammar/coaching-view'
import type { GuardCoaching } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'

// `subject` only changes the words that say guard / UIR: "sa" is the Critical Incident coaching page (3d-2).
export default function GuardCoachingCard({ data, subject = 'guard' }: { data: GuardCoaching; subject?: 'guard' | 'sa' }) {
  if (isEmptyCoaching(data)) return null
  const sa = subject === 'sa'
  const report = sa ? 'Critical Incidents' : 'UIRs'
  const categories = categoryRows(data.categories)
  const swaps = topWordSwaps(data.pairs)
  const trend = trendRows(data.monthlyTrend)
  return (
    <Card id="ai-coaching" className="scroll-mt-4">
      <CardContent className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">AI grammar coaching</h2>
          <p className="text-xs text-gray-500">Last 12 months of {sa ? "this SA's Critical Incidents" : "this guard's UIRs"}, by incident date. Staff only — never shown to guards.</p>
        </div>
        {categories.length > 0 && (
          <div>
            <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-gray-500">What gets corrected</h3>
            <ul className="space-y-0.5 text-sm">
              {categories.map((c, i) => (
                <li key={`${i}:${c.label}`} data-testid="coaching-category" className="flex justify-between gap-4"><span>{c.label}</span><span className="tabular-nums">{c.count}</span></li>
              ))}
            </ul>
          </div>
        )}
        {swaps.length > 0 && (
          <div data-testid="coaching-swaps">
            <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-gray-500">Most common word swaps</h3>
            <ul className="space-y-0.5 text-sm">
              {swaps.map((s) => (
                <li key={`${s.from}→${s.to}`} className="flex justify-between gap-4"><span>{s.from} → {s.to}</span><span className="tabular-nums">×{s.count}</span></li>
              ))}
            </ul>
          </div>
        )}
        {trend.length > 0 && (
          <div>
            <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-gray-500">Needed a correction, by month</h3>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-gray-500"><th className="font-medium">Month</th><th className="text-right font-medium">Checked</th><th className="text-right font-medium">Corrected</th></tr></thead>
              <tbody>
                {trend.map((t) => (
                  <tr key={t.month} data-testid="coaching-trend-row"><td>{t.label}</td><td className="text-right tabular-nums">{t.checked}</td><td className="text-right tabular-nums">{t.cell}</td></tr>
                ))}
              </tbody>
            </table>
            <p className="mt-1 text-xs text-gray-500">Under 5 checked {report} shows counts instead of a percentage.</p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
