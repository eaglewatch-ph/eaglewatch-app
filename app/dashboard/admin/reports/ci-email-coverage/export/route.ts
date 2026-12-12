// CSV export of the CI Email Coverage report, honoring the same filters as
// the page (shared pure filter fns — the file always matches the screen).
// Route handler, NOT a server-action file — not subject to the rate-limit ratchet.
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT, formatTimestampDatePHT } from '@/lib/datetime/pht'
import { filterClientRows, filterSiteRows, type ClientCoverageRow, type SiteCoverageRow } from '@/lib/reports/ci-coverage'
import { loadCoverage } from '../load'

export const dynamic = 'force-dynamic'

function pht(iso: string | null): string {
  return iso ? formatTimestampDatePHT(iso, { month: 'short' }) : ''
}

const CLIENT_COLUMNS: CsvColumn<ClientCoverageRow>[] = [
  { header: 'Company', accessor: (r) => r.name },
  { header: 'Covered', accessor: (r) => (r.covered ? 'yes' : 'no') },
  { header: 'Active sites', accessor: (r) => r.activeSites },
  { header: 'Sites missing recipients', accessor: (r) => r.uncoveredSites },
  { header: 'Sites with own list', accessor: (r) => r.sitesWithOwnList },
  { header: 'Incidents', accessor: (r) => r.incidents },
  { header: 'Incidents at uncovered sites', accessor: (r) => r.incidentsAtUncovered },
  { header: 'Last incident (PHT)', accessor: (r) => pht(r.lastIncidentAt) },
  { header: 'Recipients (To)', accessor: (r) => r.recipients.join('; ') },
  { header: 'Standing CC', accessor: (r) => r.cc.join('; ') },
  { header: 'Standing BCC', accessor: (r) => r.bcc.join('; ') },
  { header: 'Invalid addresses', accessor: (r) => r.invalid.join('; ') },
]

const SITE_COLUMNS: CsvColumn<SiteCoverageRow>[] = [
  { header: 'Site', accessor: (r) => r.name },
  { header: 'Client', accessor: (r) => r.clientName ?? '' },
  { header: 'Status', accessor: (r) => r.status },
  { header: 'Reaches a client', accessor: (r) => (r.toReachable ? 'yes' : 'no') },
  { header: 'Effective recipients', accessor: (r) => r.effectiveRecipients.join('; ') },
  { header: 'Source', accessor: (r) => (r.ownRecipients.length ? 'own list' : r.inherited ? 'inherited from client' : 'none') },
  { header: 'Detachment email', accessor: (r) => r.detachmentEmail ?? '' },
  { header: 'Incidents', accessor: (r) => r.incidents },
  { header: 'Last incident (PHT)', accessor: (r) => pht(r.lastIncidentAt) },
]

// The trigger for this route is a plain `<a href download>` (CoverageClient.tsx)
// — whatever bytes come back get saved to disk as a .csv no matter the status
// code. So every failure path below must answer with a clean text Response,
// never an uncaught throw (which Next's default error page would turn into a
// corrupt "csv" the admin can't explain) and never a redirect (the browser
// would just save the redirected HTML instead).
function isNextRedirect(e: unknown): boolean {
  return !!e && typeof e === 'object' && 'digest' in e
    && typeof (e as { digest?: unknown }).digest === 'string'
    && (e as { digest: string }).digest.startsWith('NEXT_REDIRECT')
}

export async function GET(request: Request) {
  try {
    await requireAdmin()
  } catch (e) {
    // A signed-out visitor's requireAdmin() redirect must still work; only a
    // signed-in non-admin's `throw new Error(...)` gets converted to a 403.
    if (isNextRedirect(e)) throw e
    return new Response('Forbidden', { status: 403 })
  }

  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'reports-admin')) {
    return new Response('Forbidden', { status: 403 })
  }

  const sp = new URL(request.url).searchParams
  const tab = sp.get('tab') === 'sites' ? 'sites' : 'companies'
  const cov = sp.get('cov') ?? 'all'
  const q = sp.get('q') ?? ''
  const client = sp.get('client') ?? ''

  try {
    const { clientRows, siteRows } = await loadCoverage()
    const today = todayPHT()

    if (tab === 'sites') {
      const rows = filterSiteRows(siteRows, { cov, q, client })
      return csvResponse(`ci-email-coverage-sites-${today}.csv`, toCsv(SITE_COLUMNS, rows))
    }
    const rows = filterClientRows(clientRows, { cov, q })
    return csvResponse(`ci-email-coverage-companies-${today}.csv`, toCsv(CLIENT_COLUMNS, rows))
  } catch (e) {
    // loadCoverage() (fetchAllRows) throws on a DB error rather than an
    // {error} envelope — no raw internals in the response body.
    console.error('ci-email-coverage export failed:', e)
    return new Response('Export failed. Please try again.', { status: 500 })
  }
}
