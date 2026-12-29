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
        intro={<>For whoever approves post tables: what the gate actually checks,
          how to clear the queue, and what to do when a proposal is blocked.
          Last updated 19&nbsp;October&nbsp;2026.</>}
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
          (Daily Reports → <strong>Post setup</strong>) and submit it. Admins can
          build one too, from the detachment&rsquo;s own{' '}
          <strong>Posts</strong> page. Either way the result is a{' '}
          <em>proposal</em>, and <strong>nothing becomes the live roster until
          an admin approves it</strong>. This page is where every site&rsquo;s
          proposal lands: <strong>Management → Post Proposals</strong>, with a
          badge counting what is waiting.
        </p>
        <p>
          Approving is what writes the posts: it creates, updates and
          deactivates rows in one transaction, creates any new areas the
          proposal named, and can switch the site&rsquo;s DAR on at the same
          moment.
        </p>

        {/* ── 2 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-rule">The approval rule</H2>
        <p>
          The gate is a <strong>delta</strong>, evaluated per shift per weekday
          — fourteen cells, not two. It objects to one thing only: a change
          that pushes a day&rsquo;s <em>permanent</em> headcount above what the
          IDOF authorises for that day. Temporary posts never count toward it.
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
          whether approving will also switch daily reporting on for that site —
          worth a glance, because it is the difference between configuring a
          site and putting it into daily operation.
        </p>

        {/* ── 4 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-review">Reviewing one proposal</H2>
        <p>
          Expand a row to get the review panel. It shows every item as a
          plain <strong>before → after</strong> list — only the fields that
          actually changed, with a <strong>New</strong>,{' '}
          <strong>Changed</strong> or <strong>Deactivating</strong> chip — then
          the same reconciliation counter the filer saw, then the controls.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Linked IDOF</strong> — attach the authorising paperwork. Required only when duty hours changed.</li>
          <li><strong>Enable DAR on approval</strong> — carried from the proposal; on by default when the filer set it. Unticking it configures the posts without starting daily reporting.</li>
          <li><strong>Approve</strong> — enabled only when the gate passes <em>and</em> the proposal is structurally valid. Both are checked, because the database hard-rejects some things the gate does not look at (a new post with no active days, a duplicate code, two Detachment Commanders).</li>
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

        {/* ── 5 ─────────────────────────────────────────────────────── */}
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

        {/* ── 6 ─────────────────────────────────────────────────────── */}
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
          bulk action.
        </p>

        {/* ── 7 ─────────────────────────────────────────────────────── */}
        <H2 id="guide-faq">FAQ &amp; gotchas</H2>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>
            <strong>Approving a post table does not make a site usable.</strong>{' '}
            Somebody still has to be able to sign in and file the DAR. Several
            zero-post sites also have no supervisor with a login; posts alone
            change nothing there.
          </li>
          <li>
            <strong>Approving puts the site into the deadline sweep.</strong>{' '}
            A site with no posts is deliberately skipped by the missed-deadline
            sweeper, because such a day cannot be encoded at all. The moment
            posts exist, its supervisors start getting deadline escalations —
            so approving a table for a site nobody can sign in to converts
            silence into a daily false alarm.
          </li>
          <li>
            <strong>A post cannot be reactivated through a proposal.</strong>{' '}
            There is no reactivate operation, and post codes are unique per
            detachment — so a proposal that recreates a deactivated post under
            its old code will pass the editor&rsquo;s validation and then fail
            at approval. Bring it back under a new code.
          </li>
          <li>
            <strong>Admins can bypass this entirely.</strong> The detachment&rsquo;s
            Posts page has a <em>&ldquo;Direct edit (bypasses approval — admin
            only)&rdquo;</em> section. Use it for genuine one-off corrections;
            everything routine should go through a proposal so it is reviewed
            and audited.
          </li>
          <li>
            <strong>Who gets told.</strong> Submitting notifies the deployment
            and manhour admins and the deployment manager. Approving or
            rejecting notifies <em>only the person who filed it</em> — not the
            site — and the rejection carries your reason. Both are in-app and
            respect the notification registry.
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
