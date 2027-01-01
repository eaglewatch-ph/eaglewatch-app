// Server-only loader for the CI Email Coverage report. Small totals (~91
// clients / ~308 active sites / <100 incidents) — three parallel reads, then
// the pure model does the thinking. Shared by page.tsx and export/route.ts.
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import {
  buildCoverage,
  type CoverageClientInput, type CoverageSiteInput, type CoverageIncidentInput,
} from '@/lib/reports/ci-coverage'

// Plain server module (no 'use server' directive) — safe to export a
// non-function constant. actions.ts, page.tsx, and export/route.ts all
// import this so the path string lives in exactly one place.
export const COVERAGE_PATH = '/dashboard/admin/reports/ci-email-coverage'

export async function loadCoverage() {
  const supabase = await createClient()
  // The recipient lists and site addresses are read by the server, for the admin tier only (page and CSV route).
  await requireAdmin()
  const contactsDb = createAdminClient()
  // All three reads go through fetchAllRows, not a plain .select(), even
  // though today's totals (~91 clients / ~308 active sites / <100 incidents)
  // sit well under PostgREST's 1000-row page cap. The cap is silent — the
  // row count still looks plausible and nothing errors, so a `clients`/
  // `detachments` table that quietly grows past it would just make the
  // report stop mentioning some sites. fetchAllRows also appends its default
  // `id` tiebreak as the LAST sort key (don't override it): `.order('name')`
  // alone is not a stable page order because names collide (this repo has
  // confirmed duplicate-named detachments), so paging on it can drop or
  // duplicate rows across pages independent of the cap. fetchAllRows throws
  // on a DB error itself, so no separate {error} check is needed below.
  const [clients, sites, incidents] = await Promise.all([
    fetchAllRows<CoverageClientInput>(() =>
      contactsDb
        .from('clients')
        .select('id, name, client_email_recipients, client_email_cc, client_email_bcc')
        .order('name'),
    ),
    fetchAllRows<CoverageSiteInput>(() =>
      contactsDb
        .from('detachments')
        .select('id, name, status, client_id, email, client_email_recipients')
        .in('status', DETACHMENT_ACTIVE_STATUSES)
        .order('name'),
    ),
    fetchAllRows<CoverageIncidentInput>(() =>
      supabase
        .from('sa_critical_incidents')
        .select('id, detachment_id, created_at')
        .is('deleted_at', null),
    ),
  ])
  return buildCoverage(clients, sites, incidents)
}
