// app/dashboard/admin/clients/idof/(hub)/post-proposals/guide/GuideTab.tsx
//
// Static admin guide — the 2nd tab of the Post Proposals review queue.
// Modelled on app/dashboard/admin/reports/post-inspections/guide/GuideTab.tsx:
// one source, two faces. This tab is the always-current master; the shared
// GuidePrintStyles turn the same DOM into the paper/PDF face, and a dated
// snapshot is committed to docs/guides/ (regenerate with
// `node scripts/guides/render-guide-pdfs.mjs`).
//
// No data fetching — page.tsx returns this before its Promise.all so the tab
// costs zero queries. idof/(hub)/post-proposals/layout.tsx already gates
// the subtree on requireAdminSection('clients').
//
// Assets convention: public/guides/post-proposals/ (currently none — the
// approval rule and the queue mechanics are the content that matters, and a
// screenshot of a queue is mostly chrome).

import GuidePrintButton from '@/components/guides/GuidePrintButton'
import { makeH2, GuideHeader, GuideToc, GuidePrintStyles } from '@/components/guides/primitives'

const TOC = [
  { id: 'guide-what', label: 'What this queue is' },
  { id: 'guide-rule', label: 'The approval rule' },
  { id: 'guide-edit', label: 'Changing posts yourself' },
  { id: 'guide-queue', label: 'Working the queue' },
  { id: 'guide-review', label: 'Reviewing one proposal' },
  { id: 'guide-idof', label: 'When it needs an IDOF' },
  { id: 'guide-bulk', label: 'Bulk approve' },
  { id: 'guide-faq', label: 'FAQ & gotchas' },
]

const H2 = makeH2(TOC)

export default function GuideTab() {
  return (
    <div className="print-root max-w-3xl">
      <GuidePrintStyles />

      <GuideHeader
        titleAs="h2"
        title="Post Proposals — Admin Guide"
        intro={<>For whoever changes or approves post tables: what the gate
          actually checks, how to apply your own changes, how to clear the
          queue, and what to do when a proposal is blocked.
          Last updated 29&nbsp;December&nbsp;2026.</>}
        actions={<GuidePrintButton />}
      />

      <GuideToc toc={TOC} />

      <div className="mt-2 space-y-4 text-sm leading-6 text-gray-800">

        {/* ── 1 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-what">What this queue is</H2>
        <p>
          A detachment&rsquo;s <strong>post table</strong> is the list of
          physical posts the DAR renders each day. No posts means no DAR can be
          filed at all — the dashboard just reads &ldquo;No posts&rdquo;, which
          says the site is broken but not that anyone is fixing it.
        </p>
        <p>
          Supervisors build that table themselves in the Supervisors Portal
          (Daily Reports → <strong>Post setup</strong>) and submit it. Their
          request is a <em>proposal</em>: <strong>nothing in it becomes the live
          roster until one admin approves it</strong>. This page is where every
          site&rsquo;s proposal lands: <strong>Management → Post
          Proposals</strong>, with a badge counting what is waiting.
        </p>
        <p>
          Admins with edit access on <strong>Clients</strong> do not need the
          queue for their own changes: on the detachment&rsquo;s{' '}
          <strong>Posts</strong> page, <strong>Apply changes</strong> saves and
          approves in one step.
        </p>
        <p>
          Approving and applying write the posts the same way: rows are created,
          updated and deactivated in one transaction, and any new areas are
          created. The site&rsquo;s DAR is switched on only if you tick the box
          for it.
        </p>

        {/* ── 2 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-rule">The approval rule</H2>
        <p>
          The gate is a <strong>delta</strong>, evaluated per shift per weekday
          — fourteen cells, not two. It objects to one thing only: a change
          that pushes a day&rsquo;s <em>permanent</em> headcount above what the
          IDOF authorises for that day. Temporary posts never count toward it.
          The same limit applies to <strong>Apply changes</strong> and to
          approving a request.
        </p>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-gray-300">
                <th className="py-2 pr-3 font-medium">What the proposal does to a shift + weekday</th>
                <th className="py-2 font-medium">Result</th>
              </tr>
            </thead>
            <tbody className="align-top">
              <tr className="border-b border-gray-100">
                <td className="py-2 pr-3">Raises the permanent count <strong>above</strong> the authorised figure</td>
                <td className="py-2"><strong>Blocked</strong> — the cell is named, e.g. &ldquo;Sun DS: 8 permanent posts vs 6 authorized&rdquo;</td>
              </tr>
              <tr className="border-b border-gray-100">
                <td className="py-2 pr-3">Raises it but stays within the authorised figure</td>
                <td className="py-2">Approves — Harborview Exchange&rsquo;s 76 / 58 cleared in one click</td>
              </tr>
              <tr className="border-b border-gray-100">
                <td className="py-2 pr-3">Lowers it, or leaves it unchanged</td>
                <td className="py-2">Approves, <em>even if that day was already over</em></td>
              </tr>
              <tr className="border-b border-gray-100">
                <td className="py-2 pr-3">Ends below the authorised figure</td>
                <td className="py-2">Approves, shown as an amber note</td>
              </tr>
              <tr className="border-b border-gray-100">
                <td className="py-2 pr-3">Changes a post&rsquo;s duty hours</td>
                <td className="py-2">Needs an IDOF <strong>linked</strong> — provenance, not arithmetic</td>
              </tr>
              <tr>
                <td className="py-2 pr-3">Deactivates a post</td>
                <td className="py-2">Approves, with the written reason the filer had to give</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>
          The third row is the one worth internalising. <strong>Removing a post
          does not require a decrease IDOF</strong> (owner ruling, confirmed at
          PR1). The system only ever enforced <em>overshoot</em>; a shortfall is
          &ldquo;allow and notify&rdquo; everywhere else, so gating removals
          here would make this tool stricter than the DAR it feeds — and would
          make a site that is <em>already</em> over impossible to fix, because
          the fix is itself a removal.
        </p>
        <p>
          A standing overshoot is also never blamed on an unrelated edit:
          renaming a post at a site that is over on Sundays still approves,
          because that proposal did not raise anything.
        </p>

        {/* ── 3 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-edit">Changing posts yourself</H2>
        <p>
          Open the detachment&rsquo;s <strong>Posts</strong> page. The{' '}
          <strong>Site shift hours</strong> card above the grid holds the hours
          used by every post that has none of its own.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Hours</strong> — one column, showing only the shift or shifts the post works. <strong>Site hours</strong> means the post follows the card above. <strong>Set own hours</strong> gives this post its own start and end; <strong>Use site hours</strong> goes back. A temporary post must have its own hours. Changing the shift clears the hours of the shift the post no longer works.</li>
          <li><strong>Duplicate</strong> — adds a new row with the same details and the next free code. The command role and any note are not copied.</li>
          <li><strong>Bulk actions</strong> — tick rows (or <strong>Select all</strong>) and use the bar at the bottom: <strong>Deactivate</strong> (one reason for all; ticked new rows are simply removed), <strong>Duplicate</strong>, <strong>Set days</strong>, <strong>Set area</strong>, <strong>Use site hours</strong> (temporary posts keep their own) and <strong>Clear</strong>.</li>
          <li><strong>Move up / Move down</strong> — reorders existing posts in the main table. A move takes effect at once, so it is available only when the site has no open request and you have no unsaved changes.</li>
          <li><strong>Posts on each day</strong> — a small table above the grid counts the DS and NS posts for every day of the week, as they will be once your changes so far take effect.</li>
        </ul>
        <p>
          <strong>Apply changes</strong> opens a confirmation that says what
          will change. There is no second approval: the posts go live as soon as
          you confirm. The button stays disabled while something blocks it,
          such as a day over the authorised headcount, and says why. If the changes touch
          duty hours, the current IDOF is already selected there; check it and
          change it if it is the wrong one, or file one if the site has none.{' '}
          <strong>Save draft</strong> keeps your work without applying it. If
          your access on Clients is read-only, you get{' '}
          <strong>Submit for approval</strong> instead.
        </p>
        <p>
          While a request is waiting for approval the grid is read-only, for
          admins too. Approve or reject it, or withdraw it to make changes.
        </p>
        <h3 className="mt-4 font-medium text-foreground">Turning DAR on</h3>
        <p>
          When the site&rsquo;s DAR is off, the Apply confirmation and the review
          panel have a tick box, <strong>Also turn DAR on for this
          site</strong>. It is <strong>off by default</strong>. It changes
          payroll: from that day, payroll hours at the site come only from the
          DAR, and guards&rsquo; sound-offs stop filling them. Tick it only when
          somebody is ready to file the DAR every day.
        </p>
        <p>
          Approving from the queue without opening a request, one row or several
          at once, never turns DAR on. Do that on the site&rsquo;s{' '}
          <strong>DAR</strong> tab, which also shows what the site still needs
          before it is ready.
        </p>

        {/* ── 4 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-queue">Working the queue</H2>
        <p>Rows are grouped by status:</p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Awaiting approval</strong> — the work. This is the only group you can select in.</li>
          <li><strong>Drafts</strong> — someone is still writing. Not yours to action; useful for seeing who has started.</li>
          <li><strong>Approved</strong> and <strong>Rejected</strong> — collapsed by default, kept as history.</li>
        </ul>
        <p>
          The <strong>Gate</strong> column is the triage signal, computed
          server-side for every submitted row so you can judge the queue without
          opening anything:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>✓ ready</strong> (green) — reconciles; approve it.</li>
          <li><strong>IDOF needed</strong> (red) — at least one cell is over the authorised figure. It cannot be approved as written.</li>
          <li><strong>hours — link IDOF</strong> (amber) — the arithmetic is fine, but a duty-hour change needs an IDOF attached before you approve.</li>
          <li><strong>Post needed</strong> (red) — approving would leave the site with no active post while DAR is on, or being switched on. It cannot be approved as written.</li>
        </ul>
        <p>
          Filter with the <strong>Ready</strong> / <strong>Blocked</strong> pills
          and the detachment picker. The <strong>DAR</strong> column shows
          whether the site&rsquo;s DAR is on now. Bulk approve does not change
          it; if it is off, the result tells you DAR was not turned on.
        </p>

        {/* ── 5 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-review">Reviewing one proposal</H2>
        <p>
          Expand a row to get the review panel. It shows every item as a
          plain <strong>before → after</strong> list — only the fields that
          actually changed, with a <strong>New</strong>,{' '}
          <strong>Changed</strong> or <strong>Deactivating</strong> chip — then
          the same reconciliation counter the filer saw, then the controls.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Linked IDOF</strong> — the authorising paperwork, required only when duty hours changed. In that case the current IDOF is already selected and is linked when you approve; change it if it is the wrong one.</li>
          <li><strong>Also turn DAR on for this site</strong> — off by default, and hidden when the site&rsquo;s DAR is already on. Left unticked, approving configures the posts without starting daily reporting.</li>
          <li><strong>Approve</strong> — one click applies the whole request. It is enabled only when the gate passes <em>and</em> the proposal is structurally valid. Both are checked, because the database hard-rejects some things the gate does not look at (a new post with no active days, a duplicate code, two Detachment Commanders).</li>
          <li><strong>Reject</strong> — opens a reason box. The reason is <strong>mandatory</strong>, and it is what the filer sees; they can reopen from the rejected proposal and fix it rather than starting over, so name the actual problem.</li>
        </ul>
        <p>
          If a red <em>&ldquo;issues block approval&rdquo;</em> box appears, that
          is the structural check, not the IDOF one — the database would refuse
          the proposal as written. Reject it with that reason.
        </p>
        <p>
          Approval is optimistically locked. Each item carries a snapshot of the
          post as it was when the filer captured it; if someone changed that
          post in the meantime the approval is refused rather than silently
          overwriting. Reload and look again.
        </p>
        <p>
          If the buttons are inert and you see{' '}
          <em>&ldquo;Your admin classification has read-only access here&rdquo;</em>,
          you have view but not edit on the <strong>Clients</strong> section.
        </p>

        {/* ── 6 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-idof">When it needs an IDOF</H2>
        <p>
          A blocked proposal is not a mistake to be argued with — it means the
          site is asking for more permanent posts on some day than it is
          authorised for. Either the proposal comes down, or the authorisation
          goes up.
        </p>
        <p>
          For the second, use <strong>File IDOF</strong> in the review panel.
          It opens <em>New Authorized Manhour (from post proposal)</em> with
          the shortfall already worked out: an <strong>increase</strong> /{' '}
          <strong>permanent</strong> line on the shift that is over, every
          weekday&rsquo;s figure set to exactly the gap between what is proposed
          and what is authorised, starting today, with the proposal id in the
          remarks. Save and you are returned to that detachment&rsquo;s Posts
          page.
        </p>
        <p>
          Check those numbers rather than trusting them blindly — the prefill
          picks the first shift the proposal raises, so a proposal that goes
          over on <em>both</em> shifts needs a second line filed by hand.
        </p>

        {/* ── 7 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-bulk">Bulk approve</H2>
        <p>
          Select rows in <strong>Awaiting approval</strong> and use{' '}
          <strong>Approve</strong> in the action bar. Only rows sitting at{' '}
          <strong>✓ ready</strong> are attempted; anything else is reported back
          to you as <strong>skipped</strong>, with the site named and the reason
          given, rather than quietly tried and failed.
        </p>
        <p>
          The server re-evaluates the gate on every row it is handed, so the
          client-side split is a convenience, not the enforcement — a row that
          went stale between page load and click is skipped by the database, not
          waved through. Read the skipped list; it is the whole point of the
          bulk action. Bulk approve never turns DAR on.
        </p>

        {/* ── 8 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-faq">FAQ &amp; gotchas</H2>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>
            <strong>Approving a post table does not make a site usable.</strong>{' '}
            Somebody still has to be able to sign in and file the DAR. Several
            zero-post sites also have no supervisor with a login; posts alone
            change nothing there.
          </li>
          <li>
            <strong>Turning DAR on puts the site into the deadline
            sweep.</strong>{' '}
            From then on a day that is not filed is reported as missed, so
            switching it on for a site nobody can sign in to converts silence
            into a daily false alarm.
          </li>
          <li>
            <strong>A deactivated post can be brought back.</strong>{' '}
            Open &ldquo;Deactivated posts&rdquo; under the grid and press
            Reactivate. It keeps its code and history, comes back without a
            command role, and goes through the same IDOF check as a new post.
            Until then its code stays taken at that site.
          </li>
          <li>
            <strong>Who gets told.</strong> Submitting notifies the deployment
            and manhour admins and the deployment manager. Approving or
            rejecting notifies <em>only the person who filed it</em> — not the
            site — and the rejection carries your reason. <strong>Apply
            changes</strong> sends no &ldquo;filed&rdquo; notice; if somebody
            else started the draft, that person is told it was approved. All
            are in-app and respect the notification registry.
          </li>
          <li>
            <strong>Templates.</strong> A proposal saved as a template by an
            admin is available organisation-wide; one saved by a supervisor is
            scoped to their site. Deactivations are never saved into a template.
          </li>
        </ul>
      </div>
    </div>
  )
}
