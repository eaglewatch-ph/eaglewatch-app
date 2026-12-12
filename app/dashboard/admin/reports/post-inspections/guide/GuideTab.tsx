// app/dashboard/admin/reports/post-inspections/guide/GuideTab.tsx
//
// PR-B: static admin guide — the 4th tab of the Post Inspections page.
// One source, two faces: this tab is the always-current master; the shared
// GuidePrintStyles below turns the same DOM into the paper/PDF face (a dated
// snapshot is committed to docs/guides/). No data fetching; the subtree
// layout.tsx already gates on requireAdminSection('post-inspections').
// Assets convention (first in-app guide): public/guides/post-inspections/.

import GuidePrintButton from '@/components/guides/GuidePrintButton'
import { makeFig, makeH2, GuideHeader, GuideToc, GuidePrintStyles } from '@/components/guides/primitives'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const ASSET = '/guides/post-inspections'

const TOC = [
  { id: 'guide-flow', label: 'What this is & how the data flows' },
  { id: 'guide-compliance', label: 'Reading the Compliance tab' },
  { id: 'guide-findings', label: 'Working the Findings worklist' },
  { id: 'guide-void-amend', label: 'Voiding & amending submissions' },
  { id: 'guide-reports', label: 'Generating the two reports' },
  { id: 'guide-settings', label: 'Detachments tab & settings' },
  { id: 'guide-faq', label: 'FAQ & gotchas' },
]

const Fig = makeFig(ASSET)
const H2 = makeH2(TOC)

export default function GuideTab() {
  return (
    <div className="print-root max-w-3xl">
      <GuidePrintStyles />

      <GuideHeader
        titleAs="h2"
        title="Post Inspections — Admin Guide"
        intro={<>For operations / discipline colleagues working the admin side: reading
          compliance, triaging findings, and producing the reports. Last updated
          19&nbsp;October&nbsp;2026.</>}
        actions={<GuidePrintButton />}
      />

      <GuideToc toc={TOC} />

      <div className="mt-2 space-y-4 text-sm leading-6 text-gray-800">

        {/* ── 1 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-flow">What this is &amp; how the data flows</H2>
        <p>
          Post Inspections replaces the old Google-Form &ldquo;logbook audit&rdquo;.
          Supervisors on duty walk <strong>rounds</strong> of their assigned areas
          each shift and file a short checklist <strong>from their phone</strong>{' '}
          (Supervisors Portal → Inspections). Every filing is verified
          automatically: the server stamps the filing time, and the phone&rsquo;s
          GPS position is compared against the site&rsquo;s location — so a check
          filed from somewhere else, or long after the fact, stands out on its own.
        </p>
        <p>
          Who is <em>expected</em> to inspect comes from the day&rsquo;s{' '}
          <strong>DAR</strong> (Daily Attendance Report): the supervisor recorded on
          a supervisory post that day is the one the checks are attributed to. No
          submitted DAR, no attribution — that is what the{' '}
          <strong>Unattributed</strong> bucket and the <code>*</code> matrix marker
          mean later in this guide.
        </p>
        <p>Each filing then flows into three admin surfaces, in order:</p>
        <ol className="list-inside list-decimal space-y-1 pl-2">
          <li><strong>Compliance</strong> — filed-vs-required per area per day (the matrix).</li>
          <li><strong>Findings</strong> — automatic follow-up items (flagged answers, distance, patterns, missed rounds).</li>
          <li><strong>Reports</strong> — a client-facing PDF, an internal PDF, and a CSV.</li>
        </ol>
        <Fig src="portal-home.png" narrow
          alt="Supervisors Portal Inspections home on a phone"
          caption="Where the data starts: the supervisor's phone. Round windows, progress dots and the current form — you never need to work this side, but it explains what the admin surfaces are counting." />
        <Fig src="portal-form.png" narrow
          alt="A filled inspection form on a phone"
          caption="A filing in progress. Equipment answers, remarks and photos; GPS capture is required before submitting." />

        {/* ── 2 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-compliance">Reading the Compliance tab</H2>
        <p>
          The Compliance tab is the default view of this page. Top to bottom:
          filters, five stat tiles, the matrix, then per-supervisor scorecards.
        </p>
        <Fig src="compliance-overview.png"
          alt="Compliance tab: filters, five stat tiles and the top of the matrix"
          caption="Filters (detachment · period · DS/NS · supervisor), the five tiles, and the matrix below." />
        <h3 className="mt-4 font-medium text-gray-900">The five tiles</h3>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Overall compliance</strong> — filed ÷ required for the shifts that have ended so far in the period, against the detachment&rsquo;s target % (set in Settings). Green when on target, amber below.</li>
          <li><strong>Checks filed</strong> — the raw <em>filed/required</em> count for the shifts that have ended. A shift still running (or not yet started) is left out until its last round window closes, so today&rsquo;s night shift counts from the next morning; the matrix still shows its live count meanwhile.</li>
          <li><strong>Zero-check area-days</strong> — days where an area required checks and got <em>none</em>. The worst signal on the page; red when above zero.</li>
          <li><strong>Flagged answers</strong> — answers that tripped a flag rule, shown as <em>serious · warning</em>.</li>
          <li><strong>Open findings</strong> — click-through to the Findings tab (section 3).</li>
        </ul>
        <h3 className="mt-4 font-medium text-gray-900">The matrix</h3>
        <p>
          Rows are <strong>areas per shift</strong>; columns are the days of the
          selected period. Each cell shows the share of required checks that were
          filed that day. The legend under the matrix is the key:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Color bands</strong> — dark = 0 filed · red = 1–59% · amber = 60–84% · green = ≥85% · grey dashed <em>n/m</em> = shift in progress (live count, click to open it, not counted in the tiles or scorecards until the shift ends) · &ldquo;—&rdquo; = shift not started yet.</li>
          <li><strong><code>n/m</code> cells</strong> — <em>filed/required</em>, shown in place of the % when a supervisor filed <em>more</em> than required (over-filing, e.g. <code>5/4</code>). Not a problem in itself; worth a look if it pairs with a Pattern finding.</li>
          <li><strong><code>*</code> marker</strong> — that day had no submitted DAR for the area&rsquo;s supervisory post (or the area was unmanned), so filings can&rsquo;t be attributed to a supervisor.</li>
          <li><strong>Blue ring</strong> — today&rsquo;s column.</li>
        </ul>
        <Fig src="compliance-matrix.png"
          alt="Compliance matrix with color bands and legend"
          caption="The matrix with its legend. Click any cell to open the submissions drawer for that area-day." />
        <h3 className="mt-4 font-medium text-gray-900">Scorecards &amp; the supervisor filter</h3>
        <p>
          Below the matrix, each supervisor gets a card — their period %, a bar
          against the target, area-days covered and zero-days — sorted worst
          first. <strong>Unattributed</strong> collects checks and days no
          submitted DAR accounts for. Picking a supervisor in the filter dims the
          matrix cells that aren&rsquo;t theirs and highlights their card; the
          period selector follows the 15-day payroll halves.
        </p>
        <Fig src="compliance-scorecards.png"
          alt="Per-supervisor scorecards, worst first"
          caption="Scorecards vs the detachment target, worst first, with the Unattributed bucket at the end." />
        <h3 className="mt-4 font-medium text-gray-900">The submissions drawer</h3>
        <p>
          Clicking a matrix cell opens a drawer listing that area-day&rsquo;s
          submissions; clicking one shows the full detail: every answer grouped by
          form section, flag chips on the answers that tripped rules, the photos
          (click to enlarge), a map pin of where it was filed, and the distance
          from the site. If a submission was amended, the drawer shows the
          recomputed day/round with a &ldquo;(recomputed)&rdquo; note.
        </p>
        <Fig src="drawer-submission.png"
          alt="Submission detail drawer with answers, flags, photo and map"
          caption="Submission detail: answers by section, flag chips, photo, GPS map pin and distance from site." />

        {/* ── 3 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-findings">Working the Findings worklist</H2>
        <p>
          Findings are <strong>automatic follow-up items</strong> — the system
          files them, admins work them. Nothing here is typed in by a supervisor.
          The kinds you will see:
        </p>
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 text-left text-sm">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-gray-500">
                <th className="border-b py-1.5 pr-3">Kind</th>
                <th className="border-b py-1.5">What produced it</th>
              </tr>
            </thead>
            <tbody className="align-top">
              <tr><td className="border-b py-1.5 pr-3 font-medium">Equipment</td><td className="border-b py-1.5">An equipment answer was flagged (e.g. marked Incomplete).</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Other</td><td className="border-b py-1.5">Any other flag rule on the form (custom rules from the form builder).</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Distance</td><td className="border-b py-1.5">Filed too far from the site (default over 200&nbsp;m; per-detachment setting).</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Pattern</td><td className="border-b py-1.5">Several checks bunched together near the end of the shift (default 5 within 20&nbsp;minutes in the last 45; per-detachment settings) — the classic &ldquo;backfilled the logbook&rdquo; shape.</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Missed round</td><td className="border-b py-1.5">The hourly sweep noticed a supervisor behind on rounds. Not tied to any submission; the supervisor is nudged automatically.</td></tr>
              <tr><td className="py-1.5 pr-3 font-medium">Visitation / Turnover</td><td className="py-1.5">Legacy kinds from flag rules on older form versions.</td></tr>
            </tbody>
          </table>
        </div>
        <p>
          Every finding carries a <strong>warning</strong> or{' '}
          <strong>serious</strong> chip and moves through one lifecycle:{' '}
          <strong>open → reviewed → resolved</strong>. <em>Reviewed</em> means
          &ldquo;a human has seen it&rdquo;; <em>resolved</em> means
          &ldquo;dealt with&rdquo;. <strong>Reopen</strong> is available on both
          reviewed and resolved rows if a finding was closed too early.
        </p>
        <Fig src="findings-worklist.png"
          alt="Findings worklist with filters and status actions"
          caption="The worklist: filters (detachment · status · severity · kind), row actions and checkboxes." />
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Undo</strong> — every status change pops a toast with an Undo button (about 12&nbsp;seconds). It restores the exact prior status.</li>
          <li><strong>Bulk actions</strong> — tick rows (or the header checkbox for the whole page) and a bar appears: <em>Mark reviewed · Resolve · Reopen</em>. The result toast reads &ldquo;Applied N · skipped M&rdquo; (skipped = rows the change didn&rsquo;t apply to) and also carries Undo. Escape clears the selection.</li>
          <li><strong>Re-scan findings</strong> — re-derives findings from the period&rsquo;s submissions. Safe to run repeatedly: it never duplicates an existing finding.</li>
          <li><strong>Notifications</strong> — an end-of-shift digest goes to admins and the detachment&rsquo;s supervisors, and an optional &ldquo;serious finding&rdquo; alert can be switched on under Notification settings.</li>
        </ul>
        <Fig src="findings-bulk-bar.png"
          alt="Findings rows selected with the bulk action bar visible"
          caption="Rows ticked → the bulk bar: Mark reviewed / Resolve / Reopen. No reason needed (unlike voiding)." />
        <Fig src="findings-undo-toast.png"
          alt="Success toast with Undo after a bulk status change"
          caption="Every status change — single or bulk — can be undone from the toast for ~12 seconds." />

        {/* ── 4 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-void-amend">Voiding &amp; amending submissions</H2>
        <p>
          Corrections happen in the <strong>submissions drawer</strong> (open any
          matrix cell). Unlike finding statuses, every correction here{' '}
          <strong>requires a reason</strong> and is audit-logged.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Amend</strong> (single submission) — fix the post, guard or shift on one filing. The system recomputes which day and round it counts toward.</li>
          <li><strong>Bulk bar</strong> (tick rows in the cell list) — <em>Void</em>, <em>Restore</em>, or amend the shift (the <em>→&nbsp;DS</em> / <em>→&nbsp;NS</em> buttons) across several filings at once.</li>
          <li><strong>Voiding</strong> removes the filing from all compliance counts and <strong>auto-resolves its open findings</strong>. It is reversible: Restore brings the filing (and its counts) back.</li>
        </ul>
        <Fig src="drawer-cell-list.png"
          alt="Cell submission list with checkboxes and the void/amend bulk bar"
          caption="The cell list with rows ticked: Void / Restore / → DS / → NS — a reason is always required." />

        {/* ── 5 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-reports">Generating the two reports</H2>
        <p>
          The <strong>export menu</strong> (the ⋮ button top-right of the
          Compliance tab) offers a CSV and two PDFs — same numbers, different
          audiences:
        </p>
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 text-left text-sm">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-gray-500">
                <th className="border-b py-1.5 pr-3">Export</th>
                <th className="border-b py-1.5 pr-3">What it contains</th>
                <th className="border-b py-1.5">When to use it</th>
              </tr>
            </thead>
            <tbody className="align-top">
              <tr>
                <td className="border-b py-1.5 pr-3 font-medium">Client Report (PDF)</td>
                <td className="border-b py-1.5 pr-3">Always the <strong>full period</strong>, regardless of on-screen filters: tiles, matrix, top-3 key findings (open ones only) and a signature block.</td>
                <td className="border-b py-1.5">Send to the client — it is written to leave the building.</td>
              </tr>
              <tr>
                <td className="border-b py-1.5 pr-3 font-medium">Internal Ops Record (PDF)</td>
                <td className="border-b py-1.5 pr-3">Honours the on-screen <strong>shift and supervisor filters</strong> and appends the full findings list for the scope.</td>
                <td className="border-b py-1.5">Internal ops / discipline file — attach it to a case or a shift review.</td>
              </tr>
              <tr>
                <td className="py-1.5 pr-3 font-medium">CSV</td>
                <td className="py-1.5 pr-3">The matrix rows, honouring the on-screen filters.</td>
                <td className="py-1.5">Spreadsheet work.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <Fig src="export-menu.png" narrow
          alt="Export menu open showing CSV and both PDF options"
          caption="The Export menu: CSV, Client Report (PDF), Internal Ops Record (PDF)." />
        <div className="rounded-lg border border-blue-200 bg-blue-50 p-4">
          <div className="font-medium text-blue-900">Sample PDFs</div>
          <p className="mt-1 text-blue-900">
            Two committed samples, generated from <strong>fabricated data</strong>{' '}
            (an invented site, Harborview Exchange, staffed by invented people
            — do not send them anywhere):
          </p>
          <ul className="mt-2 list-inside list-disc space-y-1 text-blue-800">
            <li>
              <a className={cn('inline-flex items-center md:inline underline', TAP_MD)} href={`${ASSET}/sample-client-report.pdf`} download>
                sample-client-report.pdf
              </a>{' '}
              — SAMPLE, fabricated data
            </li>
            <li>
              <a className={cn('inline-flex items-center md:inline underline', TAP_MD)} href={`${ASSET}/sample-internal-ops-record.pdf`} download>
                sample-internal-ops-record.pdf
              </a>{' '}
              — SAMPLE, fabricated data
            </li>
          </ul>
        </div>

        {/* ── 6 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-settings">Detachments tab &amp; settings</H2>
        <p>
          The <strong>Detachments</strong> tab lists every configured site. Cards
          show Enabled/Disabled, a &ldquo;No form&rdquo; chip when nothing is
          published yet, and — for enabled sites with a published form — a
          current-period <strong>compliance&nbsp;% chip</strong> (same color bands
          as the matrix) and an <strong>open-findings badge</strong>.
        </p>
        <Fig src="detachments-cards.png"
          alt="Detachments tab cards with compliance chip and findings badge"
          caption="Detachment cards: enablement, form status, current-period compliance % and open findings at a glance." />
        <p>
          Clicking a card opens that detachment&rsquo;s <strong>settings</strong>.
          You will rarely touch these day-to-day, but know where they live:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>General</strong> — the on/off switch, the compliance target %, and the findings detector thresholds (distance metres, pattern counts/windows).</li>
          <li><strong>Inspection form</strong> — the form builder: sections, questions, flag rules, versioned publishing. Editing a published form creates the next version; history stays intact.</li>
          <li><strong>Areas</strong> — which posts belong to which area (shared with the DAR&rsquo;s area grouping).</li>
          <li><strong>Assignments</strong> — which area each supervisory post inspects per shift, and how many rounds per shift are required (this is the &ldquo;required&rdquo; in every compliance number).</li>
          <li><strong>Round windows</strong> — the time windows each round should fall in (e.g. 4×3-hour windows per 12-hour shift).</li>
        </ul>
        <Fig src="detachment-settings.png"
          alt="Per-detachment settings page"
          caption="Per-detachment settings: General, form, areas, assignments and round windows." />
        <p>
          Only enable a detachment once it files DARs daily — attribution and the
          missed-round sweep both key off the day&rsquo;s DAR.
        </p>

        {/* ── 7 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-faq">FAQ &amp; gotchas</H2>
        <dl className="space-y-3">
          <div>
            <dt className="font-medium text-gray-900">A night-shift check filed at 2&nbsp;AM shows on the &ldquo;wrong&rdquo; day.</dt>
            <dd>It doesn&rsquo;t — night shifts belong to the day the shift <em>started</em>. A check filed 02:00 Tuesday during Monday&rsquo;s NS counts in Monday&rsquo;s column. All counting uses this &ldquo;operational day&rdquo;.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">A supervisor filed checks but they sit under &ldquo;Unattributed&rdquo;.</dt>
            <dd>The day&rsquo;s DAR was missing or still a <strong>draft</strong> — only a <em>submitted</em> DAR attributes checks to its supervisory-post holder. Get the DAR submitted; the attribution heals on its own.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">What exactly does the <code>*</code> on a matrix cell mean?</dt>
            <dd>That area-day had no submitted DAR for its supervisory post, or the area was unmanned — so nobody can be held to its number. It often pairs with Unattributed scorecard entries.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Do the filters change what I export?</dt>
            <dd>CSV and the <strong>Internal Ops Record</strong>: yes (shift + supervisor). The <strong>Client Report</strong>: no — it is always the full period, so you can&rsquo;t accidentally send a filtered slice to a client.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Missed-round findings keep appearing even though nobody filed anything.</dt>
            <dd>That is the point — they come from the <em>hourly sweep</em>, not from filings. A detachment that files nothing at all still accrues missed rounds (and a zero-checks anomaly) until it is disabled or starts filing.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Void or amend?</dt>
            <dd>Amend fixes a real filing recorded wrongly (wrong post/guard/shift). Void removes a filing that shouldn&rsquo;t count at all (test, duplicate, wrong site) — reversibly, with its findings auto-resolved.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Someone bulk-resolved the wrong rows.</dt>
            <dd>Hit <strong>Undo</strong> on the toast within ~12 seconds. After that, filter the rows and Reopen them — reviewed and resolved rows both take Reopen.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Where do the targets and thresholds come from?</dt>
            <dd>Per detachment, in its settings (section 6). The default target is set when the detachment is first configured; detector thresholds default to 200&nbsp;m / 5-in-20-minutes.</dd>
          </div>
        </dl>

        <p className="mt-8 border-t pt-4 text-xs text-gray-500">
          This guide is the master copy and lives in the app (Post Inspections →
          Guide). Printed/PDF copies are dated snapshots — check the app for the
          current version. All screenshots and sample reports show fabricated
          data: an invented site and invented people, captured on a test
          database.
        </p>
      </div>
    </div>
  )
}
