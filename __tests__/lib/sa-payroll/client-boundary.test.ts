// Finding 1. LIMITED regression check: it greps DIRECT import spellings in the listed client files. It does not follow the dependency graph
// (a re-export, a side-effect import or an intermediary helper would slip past it); `import 'server-only'` in the server modules and `npm run build` are the real guards.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../../..')
const SA = 'app/dashboard/reports/admin/sa-payroll'
// INVENTORY RULE: a file is listed in the task that CREATES it, never earlier (this test must pass at the end of Task 6, when the CSV modules do not exist yet)
// and never silently skipped when missing (readFileSync throws ENOENT, which is the point). Task 7 appends `${SA}/open-duties/open-duties-csv.ts`;
// Task 9 appends `${SA}/compliance/compliance-csv.ts`. The completeness test below turns a forgotten registration into a red test.
const CLIENT_FILES = [
  `${SA}/open-duties/OpenDutiesClient.tsx`, `${SA}/open-duties/OpenDutyRowActions.tsx`, `${SA}/open-duties/open-duties-csv.ts`,
  `${SA}/compliance/ComplianceMatrix.tsx`, `${SA}/compliance/compliance-csv.ts`,
  // the pre-existing 'use client' files under sa-payroll (the completeness test below needs them registered)
  `${SA}/SaPayrollClient.tsx`, `${SA}/SaPayrollFilters.tsx`, `${SA}/SaPayrollRowActions.tsx`, `${SA}/queue-config.tsx`,
  `${SA}/[id]/ReviewPanel.tsx`, `${SA}/[id]/ReadOnlyGrid.tsx`, `${SA}/[id]/OverrideAuditTrail.tsx`,
  // SA payroll day reviews, Task 8: the sticky review bar on the day page
  `${SA}/[id]/day/[date]/DayReviewBar.tsx`,
  // Task 9: the payroll detail page counter + Mark all remaining
  `${SA}/[id]/DayReviewSummary.tsx`,
  // PR 2 Task 15: the day page's flag panel
  `${SA}/[id]/day/[date]/FlagDayPanel.tsx`,
  'lib/sa-payroll/open-duty-shared.ts', 'lib/sa-payroll/open-duty-filter.ts', 'lib/sa-payroll/nudge-outcome.ts', 'lib/sa-payroll/hrefs.ts', 'lib/sa-payroll/day-review-copy.ts', 'lib/sa-payroll/day-flag-copy.ts',
  // corrections: pure modules the Fix dialog imports at runtime (fingerprint.ts is the server-only one)
  'lib/sa-payroll/corrections/types.ts', 'lib/sa-payroll/corrections/rules.ts', 'lib/sa-payroll/corrections/fix-options.ts', 'lib/sa-payroll/corrections/links.ts',
  // Task 10: the Fix dialog (a 'use client' file outside ${SA}, so the completeness walk does not see it — registered by hand)
  'components/reports/sa-payroll/SoundoffFixDialog.tsx',
  // Task 11: the Corrections page's client pieces (CorrectionsWaiting is under ${SA}, the other two are outside the completeness walk)
  `${SA}/corrections/CorrectionsWaiting.tsx`, 'components/reports/sa-payroll/CorrectionHistory.tsx',
  // PR 4b Task 8: the Requested cards (Approve / Reject)
  `${SA}/corrections/CorrectionRequests.tsx`,
  // the Corrections tab self-refresh poll (calls only the light waiting-ids action)
  `${SA}/corrections/CorrectionsLive.tsx`,
  'app/dashboard/reports/securityassistant/soundoff/[id]/FixEntry.tsx',
  // PR 4b Task 3: the pure request modules the SA dialog / provider import (pending.ts is the server-only reader)
  'lib/sa-payroll/corrections/request-state.ts', 'lib/sa-payroll/corrections/request-input.ts', 'lib/sa-payroll/corrections/request-messages.ts',
  'lib/sa-payroll/corrections/sa-wording.ts', 'lib/sa-payroll/corrections/revalidate-paths.ts',
]
// Modules that touch the scan, the loaders or the service role: each must start with `import 'server-only'`.
const SERVER_MODULES = [
  'lib/sa-payroll/open-duty-scan.ts', 'lib/sa-payroll/open-duty-backlog.ts', 'lib/sa-payroll/open-duty-period.ts',
  `${SA}/open-duties/open-duty-view.ts`, `${SA}/compliance/compliance-load.ts`, 'lib/sa-payroll/reminder-reach.ts', 'lib/sa-payroll/compliance-inputs.ts',
  'lib/sa-payroll/backlog-context.ts', 'lib/sa-payroll/open-duty-counts.ts', 'lib/sa-payroll/corrections/fingerprint.ts',
  'lib/sa-payroll/corrections/gate.ts', 'lib/sa-payroll/open-duty-anomaly.ts', 'lib/sa-payroll/approved-drift.ts', 'lib/dashboard/anomalies/rules/sa-incomplete-duties.ts',
  // Task 8: the strict readers and the commit wrappers (service-role reads / RPCs)
  'lib/sa-payroll/corrections/canonical.ts', 'lib/sa-payroll/corrections/target-state.ts', 'lib/sa-payroll/corrections/preview.ts', 'lib/sa-payroll/corrections/commit.ts',
  // Task 16: the guarded-Trash wrapper (service-role RPC + reads)
  'lib/sa-payroll/corrections/guarded-trash.ts',
  // Task 11: the correction list reader (service-role name lookups)
  'lib/sa-payroll/corrections/history.ts', 'lib/sa-payroll/corrections/controls.ts',
  // PR 4b Task 3: the strict pending-request readers + the one SA-filed predicate
  'lib/sa-payroll/corrections/pending.ts',
  // sound-off guards: the G3 engine check over the canonical model
  'lib/sa-payroll/corrections/guard-check.ts',
  // follow-ups E1/E2: applied-fix counts per (SA, period) and the DMC page's fixes list
  'lib/sa-payroll/corrections/applied-counts.ts', 'lib/sa-payroll/corrections/dmc-fixes.ts',
]
const walk = (dir: string): string[] => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]))
const SERVER_ONLY = /(open-duty-scan|open-duty-backlog|open-duty-view|open-duty-period|reminder-reach|compliance-inputs|backlog-context|nudge-open-duties|open-duty-counts|corrections\/(fingerprint|gate|canonical|target-state|preview|commit|history|controls|guarded-trash|pending|guard-check|applied-counts|dmc-fixes)|fetch-window|ledger-batch|ledger-loader|ledger-fingerprint|supabase\/admin|node:crypto)/
// [^'";]*? cannot cross a quote or a semicolon, so a side-effect import cannot swallow the next import's `from`.
const IMPORT_RE = /^import\s+(type\s+)?([^'";]*?)\s*from\s+['"]([^'"]+)['"]/gm
const runtimeImports = (src: string) => [...src.matchAll(IMPORT_RE)].filter((m) => !m[1]).map((m) => m[3])
const SERVER_ONLY_STMT = /^import\s+['"]server-only['"]/m

describe('client boundary', () => {
  it('the detector sees a runtime import and ignores a type-only one (self-test, so the guard cannot go blind)', () => {
    expect(runtimeImports("import { formatAge } from '@/lib/sa-payroll/open-duty-backlog'\nimport type { Backlog } from '@/lib/sa-payroll/open-duty-backlog'")).toEqual(['@/lib/sa-payroll/open-duty-backlog'])
    expect(runtimeImports("import {\n  a,\n  b,\n} from './x'\nimport './side-effect'\nimport { c } from './y'")).toEqual(['./x', './y'])
  })
  it.each(CLIENT_FILES)('%s has no runtime import of a server-only module', (rel) => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    const bad = runtimeImports(src).filter((spec) => SERVER_ONLY.test(spec))
    expect(bad).toEqual([])
  })
  it('COMPLETENESS: every \'use client\' file and every *-csv.ts module under sa-payroll is in the inventory', () => {
    const found = walk(SA).filter((p) => /\.(ts|tsx)$/.test(p) && (/-csv\.ts$/.test(p) || /^\s*(['"])use client\1/m.test(fs.readFileSync(path.join(ROOT, p), 'utf8').slice(0, 400))))
    expect(found.filter((p) => !CLIENT_FILES.includes(p))).toEqual([])
  })
  it('open-duty-shared.ts has no import statements at all', () => {
    expect(fs.readFileSync(path.join(ROOT, 'lib/sa-payroll/open-duty-shared.ts'), 'utf8')).not.toMatch(/^\s*import\s/m)
  })
  it('the self-test for the server-only detector sees the statement (and a commented-out one does not count)', () => {
    expect(SERVER_ONLY_STMT.test("// header\nimport 'server-only'\nimport x from 'y'")).toBe(true)
    expect(SERVER_ONLY_STMT.test("// import 'server-only'\nimport x from 'y'")).toBe(false)
  })
  it.each(SERVER_MODULES)('%s starts with `import \'server-only\'` (the real build-time guard)', (rel) => {
    expect(fs.readFileSync(path.join(ROOT, rel), 'utf8')).toMatch(SERVER_ONLY_STMT)
  })
  it.each(['lib/sa-payroll/open-duty-shared.ts', 'lib/sa-payroll/open-duty-filter.ts', 'lib/sa-payroll/compliance-view.ts'])('%s deliberately does NOT import server-only (client files import it)', (rel) => {
    expect(fs.readFileSync(path.join(ROOT, rel), 'utf8')).not.toMatch(SERVER_ONLY_STMT)
  })
})
