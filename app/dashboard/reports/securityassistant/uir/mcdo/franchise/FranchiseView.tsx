// The Franchise list's body, shared by the SA page and the admin tab. `basePath` is the route the viewer is on, so the filter, the pager and
// the export link stay there. Server-safe: the only client piece is the filter form.
import Link from 'next/link'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import McdoUrlPager from '@/components/reports/McdoUrlPager'
import { pagerHref } from '@/lib/mcdo-form/routes'
import type { FranchiseFilter, FranchisePageData } from '@/lib/mcdo-form/franchise-load'
import FranchiseFilterForm from './FranchiseFilterForm'

export type FranchiseViewResult = { ok: false } | { ok: true; filter: FranchiseFilter; data: FranchisePageData }

const TH = 'px-3 py-2 text-left font-medium'
const TD = 'px-3 py-2 align-top'

export default function FranchiseView({ result, basePath, scopeNote }: { result: FranchiseViewResult; basePath: string; scopeNote: string }) {
  if (!result.ok) {
    // a malformed or repeated filter shows nothing at all: it must not fall back to every franchise report, and there is no export to offer
    return (
      <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
        That filter is not valid.{' '}
        <Link href={basePath} className="font-medium underline">Clear filter</Link>
      </p>
    )
  }
  const { data, filter } = result
  const exportHref = pagerHref(`${basePath}/export`, { post: filter.post, month: filter.month }, 1)
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">
        Reports from franchise stores are never sent to McDo. They are kept here as a record and can be exported for the franchise owner. {scopeNote}
      </p>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <FranchiseFilterForm basePath={basePath} posts={data.posts} post={filter.post} month={filter.month} />
        {data.total > 0 && <a href={exportHref} className="text-sm font-medium text-blue-700 underline">Export CSV</a>}
      </div>
      {data.total === 0 ? (
        <p className="text-sm text-gray-500">No franchise reports.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-gray-200">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-xs text-gray-600">
              <tr><th className={TH}>UIR</th><th className={TH}>Incident</th><th className={TH}>Post</th><th className={TH}>Type</th><th className={TH}>Risk</th><th className={TH}>Guard</th></tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {data.rows.map((r) => (
                <tr key={r.id}>
                  <td className={TD}><Link className="font-medium text-blue-700 hover:underline" href={`/dashboard/reports/securityassistant/uir/${r.id}`}>{r.uirRef ?? 'Open'}</Link></td>
                  <td className={TD}><PhtDateTime value={r.incidentDate} preset="medium" /></td>
                  <td className={TD}>{r.postName}</td>
                  <td className={TD}>{r.incidentType ?? '—'}</td>
                  <td className={TD}>{r.risk ?? '—'}</td>
                  <td className={TD}>{r.guard ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <McdoUrlPager page={data.page} perPage={data.pageSize} total={data.total} basePath={basePath} params={{ post: filter.post, month: filter.month }} />
        </div>
      )}
    </div>
  )
}
