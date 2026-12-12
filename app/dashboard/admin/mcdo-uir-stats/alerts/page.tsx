import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import McdoUrlPager from '@/components/reports/McdoUrlPager'
import { MCDO_ADMIN_PATHS, parsePageParam } from '@/lib/mcdo-form/routes'
import McdoSendingShell from '../McdoSendingShell'
import { loadAlertsPage, loadTabCounts } from '../load-page'
import { gateMcdoPage } from '../page-gate'

export const dynamic = 'force-dynamic'

/** Alerts tab: the alert history, newest first, server-paged (`?page=`). */
export default async function McdoSendingAlertsTab({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const gate = await gateMcdoPage()
  if (!gate.ok) return gate.unavailable
  const [data, counts] = await Promise.all([loadAlertsPage({ page: parsePageParam((await searchParams).page) }), loadTabCounts()])
  return (
    <McdoSendingShell active="alerts" counts={counts}>
      <Card className="gap-3 py-4" data-testid="mcdo-alerts">
        <CardContent className="grid gap-3 px-4">
          <h2 className="text-base font-semibold text-gray-900">Alert history</h2>
          {data.alerts.length === 0 ? <p className="rounded-md border border-dashed border-gray-300 px-3 py-6 text-center text-sm text-gray-500">No alerts yet. Sending problems and the daily repair show up here.</p> : (
            <div className="overflow-hidden rounded-md border border-gray-200">
              <Table>
                <TableHeader><TableRow><TableHead>Alert</TableHead><TableHead>When</TableHead><TableHead>What happened</TableHead></TableRow></TableHeader>
                <TableBody>
                  {data.alerts.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="whitespace-nowrap font-medium text-gray-900">{a.kind}</TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-gray-600"><PhtDateTime value={a.createdAt} preset="medium" /></TableCell>
                      <TableCell className="whitespace-normal text-gray-700">{a.title}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <McdoUrlPager page={data.page} perPage={data.pageSize} total={data.total} basePath={MCDO_ADMIN_PATHS.alerts} />
            </div>
          )}
        </CardContent>
      </Card>
    </McdoSendingShell>
  )
}
