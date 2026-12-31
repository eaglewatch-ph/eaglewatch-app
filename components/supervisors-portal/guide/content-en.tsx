// components/supervisors-portal/guide/content-en.tsx
//
// English content for the Supervisors Portal guide. Mirrors content-tl.tsx
// section-for-section and figure-for-figure (section-parity.test.tsx
// enforces it). UI labels are quoted exactly as they appear on screen.

import { makeFig } from '@/components/guides/primitives'
import type { GuideSection } from './sections'

const Fig = makeFig('/guides/supervisors-portal')

export const EN_SECTIONS: GuideSection[] = [
  // ── 1 ────────────────────────────────────────────────────────────────
  {
    id: 'getting-around',
    label: 'Getting around',
    body: (
      <>
        <p>
          Everything lives under the dark-blue <strong>SUPERVISORS PORTAL</strong>{' '}
          header. On your phone the five most-used sections sit in the{' '}
          <strong>bottom bar</strong> — Dashboard, Roster, Daily Reports,
          Inbox — and everything else is one tap deeper behind{' '}
          <strong>More</strong>, listed under Guards, Duty Hours, Site Records and Help. On a
          desktop the tabs are grouped along the top: press <strong>Guards</strong>,{' '}
          <strong>Duty Hours</strong> or <strong>Site Records</strong> to see that group&rsquo;s tabs. Red count pills mark things waiting
          for you (unread notifications, pending requests).
        </p>
        <Fig src="nav-home-bottom.png" narrow
          alt="Portal home on a phone with the bottom bar"
          caption="The phone bottom bar: Dashboard, Roster, Daily Reports, Inbox, and More." />
        <Fig src="nav-more-sheet.png" narrow
          alt="The More sheet open on a phone"
          caption="The More sheet — the rest of the portal, one tap deeper." />
        <p>
          The <strong>bell</strong> at the top-right shows your unread count and
          jumps to your Inbox. If you look after more than one site, the
          filters sit under the header: pick a <strong>Detachment</strong> and
          the page changes at once, on the tab you are on. The choice carries
          across the other tabs.
        </p>
        <Fig src="nav-header.png" narrow
          alt="The header filter row with the detachment picker open"
          caption="The detachment picker. Choosing one navigates immediately and carries across tabs." />
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>One site only?</strong> Everything auto-scopes to it — Dashboard links even open Daily Reports with your site pre-selected, and the DAR opens solo.</li>
          <li><strong>Several sites?</strong> The <strong>Detachment</strong> picker works on every tab — tap a name to see only that site, or tick the ones you want, then <strong>Show … sites</strong>. <strong>All my sites</strong> brings them all back.</li>
          <li><strong>Admins</strong> can preview exactly what a supervisor sees: pick them under <strong>Supervisor</strong>, then turn on <strong>See it as they do</strong> — the small &ldquo;(preview) view&rdquo; label under the title is the only clue you&rsquo;re in it.</li>
        </ul>
      </>
    ),
  },

  // ── 2 ────────────────────────────────────────────────────────────────
  {
    id: 'home',
    label: 'Dashboard: your to-do list',
    body: (
      <>
        <p>
          The Dashboard is your <strong>to-do list</strong>. It greets you by
          name, then shows two parts: <strong>To do</strong> and{' '}
          <strong>Good to know</strong>.
        </p>
        <p>
          <strong>To do</strong> has one row for each thing that needs action,
          and only when there is something to act on. Each row says what it is
          and how many, with up to three lines of detail and &ldquo;and N
          more&rdquo; for the rest. Tap anywhere on a row to open the tab where
          you fix it, still on the sites you picked. Urgent (red) rows come
          first, then the warnings (amber). The rows you can get:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Today&rsquo;s DAR not filed</strong> — the sites still missing, with their status, including a site that needs a covering supervisor. Red once any is past its deadline.</li>
          <li><strong>Guard requests</strong> pending or flagged — the guard, the type and the date.</li>
          <li><strong>Open AWOL</strong> cases and <strong>overdue returns</strong> — both red.</li>
          <li><strong>Manhour audits</strong> waiting for your justification. Red when one is overdue.</li>
          <li><strong>Guards with an expired 201 document</strong> — always red. It opens the Expired list in <strong>201 Files</strong>.</li>
          <li><strong>Documents expiring within 30 days</strong> — the guard, the document and the days left. Red when one has 7 days or less. It opens <strong>201 Files</strong>.</li>
          <li><strong>Addresses to confirm</strong>.</li>
          <li><strong>Sites short of guards</strong>.</li>
          <li><strong>Sites under their authorized hours</strong> this period. A site with no finished shifts yet, or no duty hours recorded at all, is not counted.</li>
          <li><strong>Guards on duty 7 days or more in a row</strong>.</li>
        </ul>
        <p>
          <strong>&ldquo;Nothing needs you right now.&rdquo;</strong> shows only
          when every one of these was checked and found clear. If one could not
          be checked, you get a <strong>&ldquo;Could not check …&rdquo;</strong>{' '}
          row for it instead: open its link and look for yourself.
        </p>
        <Fig src="home-cards.png" narrow
          alt="The To do list on the Dashboard"
          caption="The To do list: one row for each thing that needs you, urgent (red) first. Tap a row to go and fix it." />
        <p>
          <strong>Good to know</strong> is a grid of cards under the list.{' '}
          <strong>My Sites</strong> (a health dot per site — green fully
          covered, amber short, red critical) is always there. The others show
          only when they have something to say: <strong>Out Guards</strong>,{' '}
          <strong>Sound-off (7-day)</strong> (for sites that take part),{' '}
          <strong>My Allowance</strong>, <strong>Onboarding</strong>,{' '}
          <strong>Off Today</strong>, <strong>Birthdays</strong>,{' '}
          <strong>Recent Incidents</strong> and your <strong>Inbox</strong>{' '}
          (it comes back by itself when a new notice arrives).
        </p>
        <Fig src="home-deep-cards.png" narrow
          alt="Some of the Good to know cards on the Dashboard"
          caption="Some of the Good to know cards, under the To do list." />
      </>
    ),
  },

  // ── 3 ────────────────────────────────────────────────────────────────
  {
    id: 'daily-reports',
    label: 'Daily Reports & the DAR',
    body: (
      <>
        <p>
          The DAR (Daily Activity Report) is the anchor habit: it is the signed
          record of <em>who manned which post on which shift</em>. Inspections,
          payroll timekeeping, and coverage reports all read from it — a stale
          DAR makes everything downstream stale.
        </p>
        <Fig src="dar-landing.png" narrow
          alt="Daily Reports landing page"
          caption="Daily Reports: + DAR opens today's report; + Augmentation files the side report for a guard pulled in to cover; + Beyond 12 Hours reports a guard kept past 12 hours or a post left unmanned." />
        <p>
          Open <strong>+ DAR</strong> for your site. The top shows the day, the
          payroll batch and cut-off, and — if your site has one — a{' '}
          <strong>deadline countdown</strong>: green with an hour or more left,
          amber under an hour, red once past.
        </p>
        <Fig src="dar-day.png" narrow
          alt="The DAR page with meta strip and deadline countdown"
          caption="The day's DAR: meta strip, deadline countdown, then one card per post." />
        <p>
          Posts are grouped <strong>Both shifts (DS + NS)</strong>,{' '}
          <strong>Day shift only</strong>, <strong>Night shift only</strong>.
          Tap a card to fill it in:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Guard</strong> — pick from your roster. Nobody on the post? Choose <strong>— Unmanned —</strong> and a reason box appears. A covering guard from another site? Use <strong>&ldquo;Guard is not part of roster (search any guard)&rdquo;</strong>.</li>
          <li><strong>Status</strong> — most rows are Present, so it&rsquo;s tucked behind <strong>&ldquo;Guard didn&rsquo;t report? Other status (VL, EL, SL, training, …)&rdquo;</strong>. Pick the leave/absence code that applies.</li>
          <li><strong>Time in / Time out</strong> — the actual times.</li>
        </ul>
        <Fig src="dar-post-card.png" narrow
          alt="An expanded DAR post card"
          caption="A post card: guard, times, and the tucked-away Other-status link. It saves as you type." />
        <p>
          <strong>It saves by itself</strong> — about 3 seconds after you stop
          typing, or the moment you leave a field. Watch the &ldquo;Saved&rdquo;
          line on the card. Saving keeps the day as a <strong>draft</strong>:
          nothing has been signed yet.
        </p>
        <p>
          When the day is complete, tap <strong>Submit DAR</strong> at the
          bottom of the page. That is the signature — it stamps your name and
          the time on every post, and it is what sends the day to payroll
          timekeeping. Until you submit, none of it counts.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Every unmanned post needs a reason first.</strong> If one is missing, the button tells you which post and opens it for you.</li>
          <li><strong>Past the deadline?</strong> The button reads <strong>Submit DAR (late)</strong> and asks you to type why before it will go through. The reason is kept on the record and admins are notified — a late DAR with an honest reason is fine; a missing one is not.</li>
          <li><strong>After submitting</strong> the button shows <strong>Submitted ✓</strong> with the time. You can still fix a post: the card shows an amber notice and the change is recorded as an <strong>amendment</strong>, with the old values kept in the audit log. Tap Submit again to re-sign.</li>
          <li><strong>Handling several sites?</strong> Each detachment has its own Submit button — submitting one does not submit the others.</li>
        </ul>
        <p>
          Below the posts: <strong>Handover notes</strong> (day and night
          boxes — what the incoming supervisor needs to know; also auto-saved)
          and two print buttons: <strong>Print forecast PDF</strong> (the
          planned roster on paper) and{' '}
          <strong>Print physical sign-in sheet</strong> (blank time/signature
          columns — the paper backup guards sign when there&rsquo;s no signal).
        </p>
        <Fig src="dar-handover-print.png" narrow
          alt="Handover notes and the two print buttons"
          caption="Handover notes plus the two printouts: forecast, and the physical sign-in sheet (amber button)." />
        <p>
          The side report on the landing page:{' '}
          <strong>Augmentation</strong> (a guard pulled in to cover someone,
          with hours and a reason). It takes photos and works offline — if you
          have no signal you&rsquo;ll see{' '}
          <em>&ldquo;Saved on this phone&rdquo;</em> and it sends itself later.
        </p>
      </>
    ),
  },

  // ── 4 ────────────────────────────────────────────────────────────────
  {
    id: 'post-setup',
    label: 'Setting up your posts',
    body: (
      <>
        <p>
          Before anyone can file a DAR, the site needs a{' '}
          <strong>post table</strong> — the list of physical posts the DAR
          hands you each day, one card per post. If that list is empty the DAR
          has nothing to show and the day cannot be filed at all. This is the
          screen where you build it.
        </p>
        <p>
          You propose; <strong>an admin approves</strong>. Nothing you do here
          changes the live roster on its own. That is deliberate — the post
          table drives payroll timekeeping and coverage reporting, so it gets a
          second pair of eyes before it goes live.
        </p>

        <h3 className="mt-4 font-medium text-gray-900">Finding it, and what the card is telling you</h3>
        <p>
          It lives on <strong>Daily Reports (DAR)</strong>, as a blue{' '}
          <strong>Post setup</strong> card above your submissions. The small
          line under the title is the status of your site, and it is worth
          reading before you tap:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>&ldquo;No posts yet — set them up&rdquo;</strong> — nothing exists. Start here; the DAR for this site is blocked until this is done.</li>
          <li><strong>&ldquo;Draft saved&rdquo;</strong> — you (or a colleague on this site) have work in progress that has <em>not</em> been sent. Nobody is looking at it yet.</li>
          <li><strong>&ldquo;Awaiting admin approval&rdquo;</strong> — it has been sent. There is nothing more for you to do but wait; you will be notified either way.</li>
          <li><strong>&ldquo;Rejected — reopen&rdquo;</strong> — an admin turned it down. Open it and the reason is shown at the top, with a <strong>Start from rejected proposal</strong> button so you fix that one thing instead of retyping everything.</li>
          <li>Anything else (<strong>Ready</strong>, or <strong>&ldquo;Posts configured — DAR not enabled&rdquo;</strong>) means the posts are done. You can still open it to propose changes later.</li>
        </ul>

        <Fig src="post-setup-card.png" narrow
          alt="The Daily Reports page with the blue Post setup card"
          caption="Daily Reports on a site with nothing set up yet — the blue card is the way in, and its second line is the status." />
        <h3 className="mt-4 font-medium text-gray-900">The fastest way to fill it: Seed from IDOF</h3>
        <p>
          Do <em>not</em> type 76 posts by hand. Your site is already
          authorised for a certain number of day-shift and night-shift posts on
          each day of the week — that is what the IDOF records — and{' '}
          <strong>Seed from IDOF</strong> turns that authorisation straight into
          rows. It generates one post per authorised permanent slot on each
          shift, and marks each post active only on the days it is actually
          authorised for.
        </p>
        <p>
          The dialog lets you set the code prefixes (<strong>DS</strong> and{' '}
          <strong>NS</strong> by default, giving DS-01, DS-02, NS-01 …) and
          tells you exactly how many it will make before you commit. If the
          draft already has rows, choose <strong>Append</strong> to keep them or{' '}
          <strong>Replace</strong> to clear them first.
        </p>
        <p>
          The generated codes are placeholders. Rename them to what the site
          actually calls each post whenever you have the client&rsquo;s list —
          a rename is a one-click approval later, so it is never worth delaying
          the setup for.
        </p>

        <Fig src="post-setup-seed.png" narrow
          alt="The Seed from IDOF dialog, previewing the codes it will generate"
          caption="Seed from IDOF: set the prefixes, see exactly which codes it will make, then Generate." />
        <h3 className="mt-4 font-medium text-gray-900">The other three ways to fill it</h3>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>+ Add row</strong> — one blank post at a time. Fine for a small site or a single addition.</li>
          <li><strong>Paste from spreadsheet</strong> — paste eight columns straight out of Excel (code, name, shift, days, DS in, DS out, NS in, NS out). Every line is checked and shown to you with an <strong>OK</strong> or an error <em>before</em> anything is added, and a header row is skipped automatically. Days accept <em>Daily</em>, a range like <em>Mon-Fri</em>, or a list like <em>Mon,Wed,Fri</em>.</li>
          <li><strong>Clone from detachment</strong> — copy the post table of another site you supervise. You pick the source, press <strong>Preview posts</strong> to see exactly what would be added, and only then append it.</li>
          <li><strong>Apply template</strong> — the same thing from a saved template rather than a live site.</li>
        </ul>
        <p>
          Cloning and templates append to a <em>saved</em> draft, so if you have
          unsaved edits those two buttons are greyed out with the note{' '}
          <em>&ldquo;Save your draft before cloning or using templates.&rdquo;</em>{' '}
          Tap <strong>Save draft</strong> and they come back.
        </p>

        <h3 className="mt-4 font-medium text-gray-900">Templates — do the work once</h3>
        <p>
          Once a table is right, <strong>Save as template</strong> keeps it for
          next time. Give it a name; the posts you added or changed are saved
          (deactivations are not). A template you save is available to
          supervisors assigned to this site; a template an admin saves is
          available across the organisation. For a chain of near-identical
          sites this turns setup into a two-click job.
        </p>

        <h3 className="mt-4 font-medium text-gray-900">Filling in a row</h3>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Code</strong> and <strong>Name</strong> — the short label and what the post is called on site. Both are required, and codes must be unique. The code of a post that was deactivated at this site is still taken, so use another one. To bring that post back instead, open &ldquo;Deactivated posts&rdquo; under the table and press Reactivate.</li>
          <li><strong>Shift</strong> — <strong>DS</strong> (day), <strong>NS</strong> (night), or <strong>BOTH</strong> if the post is manned around the clock. A BOTH post counts once on each shift.</li>
          <li><strong>Type</strong> — <strong>Permanent</strong> for the standing post; <strong>Temporary</strong> for a short-term one. Only permanent posts are checked against the authorised numbers.</li>
          <li><strong>Days</strong> — which days of the week the post exists. <strong>Daily</strong>, <strong>Weekdays</strong> and <strong>Weekends</strong> are one tap; otherwise tick the days. A post with no days is hidden from the DAR entirely, so at least one is required.</li>
          <li><strong>Cmd role</strong> — mark the <strong>DC</strong> (Detachment Commander) and <strong>ADC</strong> posts. There can be only one of each; DC is always permanent day shift and ADC always permanent night shift, and choosing one sets those for you.</li>
          <li><strong>Area</strong> — optional grouping, used by inspection rounds. Pick an existing area or <strong>+ New area…</strong> and type a name.</li>
          <li><strong>Hours</strong> — one column for the post&rsquo;s duty hours, showing only the shift or shifts it works. <strong>Site hours</strong> means the post follows the site&rsquo;s normal duty hours. Only when this post genuinely differs, tap <strong>Set own hours</strong> and enter the start and end; <strong>Use site hours</strong> goes back. A temporary post must have its own hours. Changing the shift clears the hours of the shift it no longer works.</li>
        </ul>
        <p>
          Rows carry a chip so you can see what you have touched:{' '}
          <strong>New</strong>, <strong>Changed</strong>, or{' '}
          <strong>Deactivating</strong>. A changed row has a{' '}
          <strong>Revert</strong> button that puts it back; a new row has{' '}
          <strong>Remove</strong>. To retire an existing post use{' '}
          <strong>Deactivate</strong> — it asks for a written reason, which is
          required, and <strong>Undo</strong> reverses it while you are still
          drafting.
        </p>

        <h3 className="mt-4 font-medium text-foreground">Duplicate, and changing several posts at once</h3>
        <p>
          <strong>Duplicate</strong> on a row adds a new row with the same
          details and the next free code. The command role and any note are not
          copied.
        </p>
        <p>
          To change several posts together, tick their boxes (or{' '}
          <strong>Select all</strong>). A bar appears at the bottom with{' '}
          <strong>Deactivate</strong> (one reason for all; ticked new rows are
          simply removed), <strong>Duplicate</strong>, <strong>Set days</strong>,{' '}
          <strong>Set area</strong> and <strong>Use site hours</strong>{' '}
          (temporary posts keep their own).
        </p>

        <Fig src="post-setup-rows.png" narrow
          alt="One post row expanded, showing every field"
          caption="A row opened up. Keep the post on site hours unless its hours really differ." />
        <h3 className="mt-4 font-medium text-gray-900">The counter at the top — read it before you submit</h3>
        <p>
          The grey bar reads something like{' '}
          <strong>&ldquo;76 DS / 58 NS proposed · IDOF authorizes 76 / 58 ·
          match&rdquo;</strong>. It compares what you are proposing against what
          the site is authorised for, on every shift and every day of the week —
          fourteen combinations, not two — and it updates as you type.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Red lines</strong> name a day you have gone <em>over</em> — e.g. &ldquo;Sun DS: 8 permanent posts vs 6 authorized&rdquo;. This is the one thing that will stop an approval. Either remove a post from that day, or the authorisation has to be raised first.</li>
          <li><strong>Amber lines</strong> mean that day is <em>under</em> the authorised number. That is allowed — it is information, not a problem — and it does not block anything.</li>
          <li><strong>&ldquo;Duty-hour change — IDOF link required at approval&rdquo;</strong> means you changed a post&rsquo;s in/out times. That is fine; the admin attaches the paperwork when they approve.</li>
        </ul>
        <p>
          Removing a post, or taking a day off one, never needs paperwork from
          you. Only going <em>above</em> the authorised number does.
        </p>

        <Fig src="post-setup-counter.png" narrow
          alt="The reconciliation counter showing one red over-authorization line"
          caption="Six day-shift posts proposed on a Sunday that authorizes five — the one thing that stops an approval." />
        <h3 className="mt-4 font-medium text-gray-900">Sending it, and what happens next</h3>
        <p>
          <strong>Save draft</strong> keeps your work privately — come back to
          it any time. <strong>Submit for approval</strong> sends it. If
          anything is structurally wrong (a missing name, a duplicate code, a
          post with no days) the button stays disabled and the problems are
          listed in red above the grid — tap one and it scrolls you to the
          offending row.
        </p>
        <p>
          Once submitted the grid goes read-only and the pill reads{' '}
          <strong>Awaiting approval</strong>. Changed your mind, or spotted
          something? <strong>Withdraw</strong> pulls it back to a draft so you
          can edit and send again.
        </p>
        <p>
          The admins responsible for deployment are notified the moment you
          submit. When they decide, <strong>you</strong> are notified —
          personally, not the whole site — with the outcome and, if it was
          turned down, the reason. One admin <strong>Approve</strong> applies the
          whole request; there is no second step. Approval is the moment it becomes the live
          DAR roster; the admin can switch the DAR on for the site at the same
          time.
        </p>
      </>
    ),
  },

  // ── 5 ────────────────────────────────────────────────────────────────
  {
    id: 'inspections',
    label: 'Inspection rounds',
    body: (
      <>
        <p>
          If your detachment runs post inspections, the Inspections tab lists
          your assigned areas for the current shift. The pill on each card
          tracks the clock — <em>&ldquo;Round 2 of 4 · closes in 1h
          10m&rdquo;</em> — and the dots (●○○○) show rounds filed vs required.
          The blue <strong>&ldquo;Your area today&rdquo;</strong> pill marks the
          area attributed to you from today&rsquo;s DAR.
        </p>
        <Fig src="insp-home.png" narrow
          alt="Inspections home on a phone"
          caption="Round windows, progress dots and the File button per post. An amber Draft chip means a saved, unsubmitted form." />
        <p>Tap <strong>File</strong> on a post:</p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>The guard on post is <strong>prefilled from today&rsquo;s DAR</strong> — another reason to keep the DAR current. Use <strong>Change</strong> if someone else is actually there.</li>
          <li>Answer the checklist. A ⚑ hint under an answer means that answer will raise a finding for the admin side — answer honestly; the hint is not a block.</li>
          <li>Photos upload the moment you pick them — wait for <strong>✓ done</strong> before submitting.</li>
          <li><strong>GPS is required</strong>: tap <strong>Capture Location</strong> and wait for the green &ldquo;Location captured&rdquo;. If it fails, the error tells you exactly what to fix (permission, GPS off, or move nearer a window) — then <strong>Try again</strong>.</li>
        </ul>
        <Fig src="insp-form.png" narrow
          alt="A filled inspection form on a phone"
          caption="A filing in progress: one-tap answers, photos, and the GPS capture card at the bottom." />
        <p>
          Half-finished forms keep themselves as a <strong>draft on your
          phone</strong> — reopen the same post and everything is still there.
          If you fall behind on rounds, the system nudges you (<em>&ldquo;…is
          behind on DS rounds (1 of 3 expected)&rdquo;</em>), and at end of
          shift a digest goes to you and the admins. Filed checks land on the
          admin Compliance matrix and Findings worklist — your filings are the
          proof your rounds happened.
        </p>
      </>
    ),
  },

  // ── 6 ────────────────────────────────────────────────────────────────
  {
    id: 'roster',
    label: 'Roster & guard profiles',
    body: (
      <>
        <p>
          The Roster tab is your manpower picture. Guards are grouped into four
          sections — <strong>On Duty Guards</strong>, <strong>Out
          Guards</strong> (on leave, suspended, AWOL-in-process, benched, or
          borrowed out — expected back), <strong>Pending Guards</strong> (new /
          for interview / OJT), and <strong>Permanent Out Guards</strong>{' '}
          (resigned, dismissed, etc. — collapsed by default).
        </p>
        <Fig src="roster-matrix.png" narrow
          alt="The manpower computation table"
          caption="The Manpower Roster Computation Table: required vs on-duty, reliever math, and the day-off health check (MDDBDO)." />
        <p>
          The summary strip at the top does the math for you: required
          headcount (from the site&rsquo;s authorization) vs on-duty, with a{' '}
          <strong>LACKING / COMPLETE / WITH DAY-OFF</strong> verdict, the
          reliever requirement, and <strong>days between day-offs</strong>{' '}
          (MDDBDO, how often your guards are actually getting a day off — a
          fatigue check). Tap <strong>How this is computed</strong> to open the
          full computation table.
        </p>
        <p>
          On the <strong>On Duty</strong> section header, an amber{' '}
          <strong>⚠ Arrivals due</strong> pill counts guards who haven&rsquo;t
          confirmed arrival at post; tap it to filter down to them, and use{' '}
          <strong>Record Arrival</strong> when a guard reports in by call/text.
          The table&rsquo;s <strong>Sound-off</strong> column shows only when a
          guard there has an arrival to show.
        </p>
        <Fig src="roster-onduty.png" narrow
          alt="The On Duty section with the arrivals-due pill"
          caption="On Duty Guards with the ⚠ Arrivals due filter and the per-guard Sound-off column." />
        <p>Each row carries quick actions:</p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Movement</strong> — file a movement for this guard (section 6).</li>
          <li><strong>Request</strong> — file a leave/day-off/transfer request (On Duty only).</li>
          <li><strong>History</strong> — this guard&rsquo;s movements &amp; requests, pre-filtered.</li>
          <li>The <strong>Contact</strong> cell is tap-to-call; a <strong>+N</strong> badge means more numbers behind it.</li>
          <li>Guards on sick / emergency / paternity / maternity leave get a <strong>+ 3rd Day Update</strong> button — log your follow-up calls there (who called, when, remarks). The <strong>Days Due</strong> chip turns amber on the due day and red when overdue. When the guard is coming back, file the <strong>Back-to-Duty request</strong> from the same card.</li>
        </ul>
        <Fig src="roster-actions.png" narrow
          alt="The 3rd-Day Leave Update modal"
          caption="The 3rd-Day Leave Update: log calls to guards on leave, and file the Back-to-Duty request from here." />
        <p>
          From a guard&rsquo;s History you can open their{' '}
          <strong>limited profile</strong> — personal details, contact, tenure,
          warnings and offenses. Financial details, dependents and training
          records are admin-only.
        </p>
      </>
    ),
  },

  // ── 7 ────────────────────────────────────────────────────────────────
  {
    id: 'movements-requests',
    label: 'Movements & Requests',
    body: (
      <>
        <p>
          One page, two lists. The rule of thumb:{' '}
          <strong>a movement records what already happened</strong> (a guard
          got sick, went AWOL, backed out);{' '}
          <strong>a request asks permission for something ahead of time</strong>{' '}
          (vacation leave, a day-off swap, a transfer). The strip at the top
          counts what needs eyes — pending requests, movements awaiting review,
          guards currently out — and lists what starts or returns this week.
        </p>
        <Fig src="mr-overview.png" narrow
          alt="Movements and Requests page overview"
          caption="The summary strip is tappable — each chip filters the list below it." />
        <p>
          <strong>New Guard Movement</strong> lets you file: the leave types
          (Sick / Emergency / Educational / Paternity / Maternity / 201
          Completion / Training), Under Investigation, AWOL (Verified), On Duty
          - Borrowed, Request Back to Duty, and Back Out. Attach photos where it
          helps. Your filing is <em>forwarded to admin for review</em> — the
          status pill stays <strong>pending</strong> (amber) until they
          acknowledge. Note: <strong>Vacation Leave is not here</strong> — VL
          goes through a Request.
        </p>
        <p>
          <strong>New Guard Request</strong> offers four types:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Vacation Leave</strong> — date range + the guard&rsquo;s request letter (photo or PDF).</li>
          <li><strong>Swap Day-off</strong> — one day; co-guards at the site are notified to vote.</li>
          <li><strong>Consecutive Day-off</strong> — two adjacent rest days (only where the site allows it).</li>
          <li><strong>Transfer</strong> — move to another detachment on an effective date.</li>
        </ul>
        <Fig src="mr-tiles.png" narrow
          alt="The New Guard Request modal with guard and request type"
          caption="New Guard Request: pick the guard first, then the request type — the form loads in the same window." />
        <p>
          Every request form shows you the <strong>impact before you
          submit</strong>: who else is off those dates, the reliever picture,
          and a projection box (<em>&ldquo;⚠ If this request is
          approved&rdquo;</em>). You close with your{' '}
          <strong>recommendation</strong> — ✓ Yes, ✗ No, or ⚑ For Revision —
          plus a reason. The request letter upload and the reason are required.
        </p>
        <Fig src="mr-form.png" narrow
          alt="A filled Vacation Leave request form"
          caption="A VL request: dates, letter upload, the site-impact panel, and your recommendation. Shown filled — submit only when real." />
        <p>What the status pills mean:</p>
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 text-left text-sm">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-gray-500">
                <th className="border-b py-1.5 pr-3">Status</th>
                <th className="border-b py-1.5">Meaning</th>
              </tr>
            </thead>
            <tbody className="align-top">
              <tr><td className="border-b py-1.5 pr-3 font-medium">Pending</td><td className="border-b py-1.5">Awaiting admin review.</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Approved</td><td className="border-b py-1.5">Approved — <strong>takes effect by itself on the start date</strong>. The guard&rsquo;s status flips that morning, and swap / consecutive day-offs return automatically after.</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Flagged</td><td className="border-b py-1.5">Returned to you for revision — open it and <strong>Revise</strong>, or cancel and re-file.</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Cancelled</td><td className="border-b py-1.5">Rolled back. Final.</td></tr>
            </tbody>
          </table>
        </div>
        <Fig src="mr-statuses.png" narrow
          alt="Request rows with status pills"
          caption="Requests with their status pills. Hover/long-press a pill for its definition." />
        <p>
          While a request is <strong>pending</strong> you can <strong>Edit</strong>{' '}
          the dates and reason; anything else, cancel and re-file. You can{' '}
          <strong>Cancel</strong> your own pending or flagged request any time.
          If an approved request already took effect, an admin cancelling it
          rolls the guard back to On Duty.
        </p>
      </>
    ),
  },

  // ── 8 ────────────────────────────────────────────────────────────────
  {
    id: 'dmc',
    label: 'DMC & sound-offs',
    body: (
      <>
        <p>
          The DMC (Detachment Manhour Chart) is the payroll-facing grid:{' '}
          <strong>one row per guard, one column per day</strong>, built from the
          guards&rsquo; own sound-offs (their time-in/time-out selfies). Each
          site is split into <strong>Day shift</strong> and{' '}
          <strong>Night shift</strong>. A guard who worked both appears in both,
          each with only that shift&rsquo;s hours; a small grey{' '}
          <strong>DS</strong> / <strong>NS</strong> marks a day worked on the
          other shift. The italic <strong>Filled DS</strong> or{' '}
          <strong>Filled NS</strong> row at the top of each section shows
          present out of authorized per day, such as <strong>1/2</strong>:{' '}
          <strong>red</strong> when a finished shift is short,{' '}
          <strong>amber</strong> when over. A short shift stays grey while the
          day&rsquo;s DAR is not submitted yet, or when present guards with no
          shift chosen could fill the day&rsquo;s gaps, day and night added
          together (hover the figure to see their names).
          The count covers every guard of the
          site, whatever you searched or filtered. The <strong>Total</strong>{' '}
          column sums each row, and the Grand Total row sums each day.
        </p>
        <p>
          In the current period every guard assigned to the site and on duty is
          listed, even with no hours yet (under <strong>No shift yet</strong>).
          For those guards, <strong>Off</strong> means the site&rsquo;s DAR for
          that day was submitted and does not name them. The grey{' '}
          <strong>x</strong> means not recorded.
        </p>
        <p>
          The period is at the top; <strong>Custom dates</strong> opens the two
          date boxes. The count tiles are also the filters: tap one to apply it,
          tap it again to clear (the <strong>Confirmed</strong> box only counts
          and does not filter). <strong>Day-off</strong> has its own small
          button under them. Each site&rsquo;s name carries{' '}
          <strong>DMC signed</strong> or <strong>DMC not signed</strong> once a
          DMC exists for the period.
        </p>
        <p>
          <strong>Confirm N clean</strong> under a site&rsquo;s name confirms,
          in one step, its entries that need no look; the small check with a
          number under the name row does the same for one day. Clean means a
          past day with no flag, no extension, hours counted, no time on duty
          left uncounted on a DAR, and no disagreement between the DAR and the
          sound-off. An entry corrected or added by hand is not clean. You are
          asked first. Everything else stays unconfirmed for
          you to open one cell at a time, and your own record is never included.
          When the dates shown are one payroll period of the site,{' '}
          <strong>Print draft DMC</strong> opens a watermarked preview. It is not
          the signed DMC: nothing is saved, numbered or signed.
        </p>
        <Fig src="dmc-pivot.png" narrow
          alt="The Day shift section of the DMC grid, with the ? button above it"
          caption="The DMC pivot, Day shift section. The ? button above the grid opens the key to every color and mark." />
        <Fig src="dmc-night.png" narrow
          alt="The Night shift section of the DMC grid"
          caption="Further down the same site: the Night shift section, with its own Filled NS row." />
        <p>Cell colors and marks (tap the <strong>?</strong> button, &ldquo;What the colours mean&rdquo;):</p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Amber</strong> — over authorized hours (a duty extension).</li>
          <li><strong>Sky blue</strong> — under authorized hours (undertime).</li>
          <li><strong>Red</strong> — needs attention (a missing start or end sound-off, an hours mismatch, a day-off conflict).</li>
          <li><strong>Purple</strong> — duplicate sound-off.</li>
          <li><strong>Green dot</strong> — confirmed · <strong>✎</strong> — edited · <strong>+</strong> — manually added · <strong>D</strong> — day-off · <strong>Off</strong> — not on the submitted DAR · <strong>x</strong> — not recorded.</li>
        </ul>
        <p>
          Tap a cell to open its detail card: the <strong>Start of Duty</strong>{' '}
          and <strong>End of Duty</strong> tabs, the sound-off photo, who
          submitted it and when, shift, hours rendered, and a GPS link. An amber{' '}
          <strong>Pending</strong> tab means the guard hasn&rsquo;t filed that
          side of the session yet. What you can do there depends on your access
          — SAs assigned to the site can edit, delete, or file a missing side
          on the guard&rsquo;s behalf (your name is recorded as the submitter).
        </p>
        <Fig src="dmc-cell-card.png" narrow
          alt="The sound-off cell detail card"
          caption="A cell's detail card: photo, submitter, GPS, and the Start/End tabs." />
        <p>
          A 🔒 <strong>&ldquo;Period closed&rdquo;</strong> badge means that
          payroll period is locked — every edit on the grid is blocked with{' '}
          <em>&ldquo;Payroll period is closed. Ask an admin to reopen
          it.&rdquo;</em> That is intentional: the period has been billed. The
          separate <strong>&ldquo;DMC signed&rdquo;</strong> badge only tracks
          the physical sign-off document, not the lock. A site with no DMC for
          the period shows no badge.
        </p>
      </>
    ),
  },

  // ── 9 ────────────────────────────────────────────────────────────────
  {
    id: 'manhour',
    label: 'Manhour Audits & Deviation',
    body: (
      <>
        <p>
          <strong>Manhour Audits</strong> is due process before discipline: the
          biometric time-clock&rsquo;s scans are compared against your signed
          DAR, and every mismatch becomes a <strong>discrepancy</strong> you get
          to explain first. Each audit covers one site and payroll period, and
          shows the two records side by side — <em>DAR (supervisor
          sign-off)</em> vs <em>Biometric (deduped event)</em> — with a typed
          chip per discrepancy (No Time IN, Undertime, Tardy, Wrong I/O, …).
        </p>
        <Fig src="audits-card.png" narrow
          alt="An audit card with SLA badge and discrepancy chips"
          caption="An audit: awaiting/responded counts, the SLA badge, and one row per discrepancy." />
        <p>
          You have an <strong>SLA to respond</strong> (72 hours by default —
          the page header states yours). The badge counts down:{' '}
          <em>&ldquo;36h left&rdquo;</em> turns amber inside 24 hours and red{' '}
          <em>&ldquo;SLA overdue&rdquo;</em> after. To respond, expand a
          discrepancy and <strong>Justify this discrepancy</strong> — explain
          why the biometric differs from the DAR (guard deployed elsewhere,
          machine error, …) and <strong>Submit Justification</strong>. Many
          rows with one cause? <strong>Justify All (N)</strong> applies one
          justification to every awaiting row matching your filters. Your text
          goes to the admin who decides the disposition; the row flips{' '}
          <strong>Awaiting → Responded</strong>.
        </p>
        <Fig src="audits-justify.png" narrow
          alt="The justification form on a discrepancy"
          caption="Justifying: one clear sentence about what actually happened is enough." />
        <p>
          The <strong>Trends</strong> tab charts your discrepancies across
          payroll periods per site and type — falling lines mean your DARs and
          the machine agree more.
        </p>
        <p>
          <strong>Manhour Deviation</strong> compares{' '}
          <strong>authorized vs actual hours</strong> per site for the period. A
          red <strong>▼</strong> means fewer hours rendered than the site is
          budgeted for (undermanned — check for unfilled posts, undertime, or a
          wrong duty-time reference); a green <strong>▲</strong> means more
          (extensions or double duty — worth a sanity check).
        </p>
        <Fig src="deviation.png" narrow
          alt="The Manhour Deviation page"
          caption="Authorized vs Actual vs Deviation per site. Red ▼ under, green ▲ over." />
        <p>
          A site that has authorized hours but <strong>no duty hours recorded
          at all</strong> in the period is not shown as short. It is listed
          apart under <strong>No hours recorded</strong> and left out of the
          table and every total, because there is nothing to compare. When no
          other site has authorized hours, the number cards are not shown.
        </p>
      </>
    ),
  },

  // ── 10 ───────────────────────────────────────────────────────────────
  {
    id: 'ddo',
    label: 'DDO — Duty Detail Orders',
    body: (
      <>
        <p>
          The Duty Detail Order tab lists the generated Duty Detail Orders for your sites.{' '}
          <strong>View</strong> opens the printable document (it offers Print
          automatically); <strong>PDF</strong> downloads it;{' '}
          <strong>Copy</strong> grabs the DDO number. The status pills:{' '}
          <strong>Current</strong> (green — the active order),{' '}
          <strong>Superseded</strong> (gray — replaced by a newer one), and{' '}
          <strong>Voided</strong> (red, struck through — hover the pill for the
          reason).
        </p>
        <Fig src="ddo-list.png" narrow
          alt="The DDO list with status pills and the regeneration panel"
          caption="Your DDOs with status pills, and the request-a-fresh-DDO panel above the list." />
        <p>
          When your roster changes, the current DDO is stale — use{' '}
          <strong>&ldquo;Roster changed? Request a fresh DDO&rdquo;</strong>:
          tap <strong>Request regeneration</strong> on the site, optionally say
          what changed, and an admin is notified to regenerate. The chip flips
          to <strong>Requested ✓</strong>; one open request per site.
        </p>
      </>
    ),
  },

  // ── Licences ─────────────────────────────────────────────────────────
  {
    id: 'licences',
    label: 'Expired Security Licences',
    body: (
      <>
        <p>
          You are told about guards&rsquo; security licences in two ways. Every
          week you get <strong>one line-up</strong> of your guards whose licence
          has expired, and a short notice in between when a guard&rsquo;s licence{' '}
          <em>newly</em> expires. You also get a heads-up{' '}
          <strong>30 days before</strong> a licence expires — the guard gets the
          same reminder. A guard with an expired licence should be off duty.
        </p>
        <p>
          The list is on the <strong>201 Files</strong> page: tap the <strong>Licences</strong> pill (the other pills are
          Expiring (30 days), Expired, Newly Renewed and Pending verification).
          It shows your guards only. Each row has a{' '}
          <strong>Last notice</strong> column — the date the guard was last told,
          or &ldquo;—&rdquo; if never — and a red{' '}
          <strong>Expired — should be off duty</strong> tag on expired licences.
          A <strong>Renewal in review</strong> tag means a renewal is already
          waiting for HR approval; those guards are left off the list unless
          you tick <strong>Include renewals in review</strong>.
        </p>
        <Fig src="licences.png"
          alt="The Licences list with an expired guard, a renewal in review and licences expiring soon"
          caption="201 Files → Licences: the red Expired tag, the Renewal in review tag and each guard's licence date." />
        <Fig src="licences-detail.png"
          alt="Close-up of the licence expiry, renewal, last notice and flags columns of the Licences list"
          caption="Close-up of the same list, for a small screen: licence date, Renewal in review, Last notice and the red Expired tag, row by row." />
        <p>
          <strong>Guards with no licence date.</strong> A guard whose licence
          date was never entered is on none of these lists, so no notice ever
          goes to them. Open the <strong>Window</strong> menu and choose{' '}
          <strong>No licence date</strong> (it shows how many, for example{' '}
          &ldquo;No licence date (3)&rdquo;) to see them. It lists guards only,
          from your own detachments. The licence expiry shows &ldquo;—&rdquo;
          and &ldquo;No date&rdquo;, each row carries a gray{' '}
          <strong>No licence date on file</strong> tag, and the Last notice
          column is gone. <strong>Notify now</strong> does not appear here — no
          notice can be sent to a guard without a date, and a line under the
          filters says so. Tap <strong>File renewed licence photo</strong> on
          the guard&rsquo;s row; HR enters the date, and the guard then moves to
          the normal list.
        </p>
        <Fig src="licences-no-date.png"
          alt="The Licences list in the No licence date window"
          caption="The No licence date window: guards without a date, no Notify now, and the line telling you to file the licence photo." />
        <Fig src="licences-no-date-detail.png"
          alt="Close-up of the licence expiry and flags columns in the No licence date window"
          caption="Close-up of the same window, for a small screen: No date in the licence expiry column and the gray No licence date on file tag on every row." />
        <p><strong>To remind guards right now — Notify now:</strong></p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>Tick the guards you want (the <strong>Select all rows on this page</strong> box ticks the page). A blue bar shows how many are selected; <strong>Clear</strong> unticks everyone.</li>
          <li>Tap <strong>Notify now</strong>. It stays grayed out until you tick at least one guard, and it is grayed out again when <strong>more than 50 guards</strong> are ticked — hover it and it says &ldquo;Notify at most 50 guards at a time&rdquo; with the number ticked. You can keep more ticked (for the downloads, up to 200), but untick some with <strong>Clear</strong> or by hand and send in batches of 50 or fewer.</li>
          <li>Check the question that appears, then tap <strong>Send now</strong>. Each guard whose licence is due gets a notice on their own account, and you (HR when the guard has no supervisor) get one too.</li>
          <li><strong>The 24-hour rule:</strong> a guard already notified in the last 24 hours, or with a renewal in review, is skipped — nothing is sent twice in a day.</li>
        </ul>
        <p>
          A green line then tells you what happened, for example &ldquo;Sent for
          3 guards (3 to the supervisor or HR, 2 on the guard&rsquo;s own
          account)&rdquo;. Other parts you may see: <strong>already notified in
          the last 24 hours</strong>, <strong>already waiting for the next daily
          run (8 am)</strong>, <strong>still sending — will go out with the next
          daily run (8 am)</strong>, <strong>not eligible (renewal in review or
          licence not due)</strong>, <strong>not in your detachments</strong>,
          and <strong>could not be sent — try again tomorrow</strong>. If you
          see &ldquo;Could not send the notices — check your connection&rdquo;,
          just try again; nothing is sent twice within 24 hours. The{' '}
          <strong>Last notice</strong> column updates by itself.
        </p>
        <p><strong>A guard who already renewed:</strong></p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>Tap <strong>File renewed licence photo</strong> on the guard&rsquo;s row, fill in the form and attach the photo of the new licence. The button is grayed out while a renewal is already in review.</li>
          <li>Have the guard give the <strong>hard copy</strong> of the LESP documents to the office — the office keeps it.</li>
          <li>For help with a renewal, call the <strong>Training Officer</strong>.</li>
        </ul>
        <h3 className="mt-4 font-medium text-foreground">201 Files: dates and copies</h3>
        <p>
          Under <strong>Expiring (30 days)</strong> and{' '}
          <strong>Expired</strong>, each document shows its expiry date, its
          status and <strong>Submit renewal</strong> (<strong>Renew</strong> on
          a phone). The soft copy (the scan on file) and hard copy (the
          original paper) are under the guard&rsquo;s name: tap{' '}
          <strong>Copies</strong>. The button also says how many originals are
          still <strong>to collect</strong> from the guard and how many are{' '}
          <strong>overdue</strong>.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>The list has one line per document with its <strong>Soft</strong> and <strong>Hard</strong> badges, including documents you have filtered out of the columns.</li>
          <li>When you get the original from the guard, tap <strong>Mark original collected</strong>.</li>
          <li>Marked by mistake? <strong>Undo collected</strong> shows on the marks you recorded yourself.</li>
          <li><strong>Newly Renewed</strong> and <strong>Pending verification</strong> still show the badges on each row.</li>
        </ul>
      </>
    ),
  },

  // ── 11 ───────────────────────────────────────────────────────────────
  {
    id: 'notifications-training',
    label: 'Inbox & Training',
    body: (
      <>
        <p>
          <strong>Inbox</strong> lists your notifications, newest first. The left
          border is the priority — red critical, amber high — and the blue dot
          marks unread. <strong>Tapping a row opens the exact screen it&rsquo;s
          about</strong> (a DAR date, an audit, a flagged movement) and marks it
          read; the ✓ marks read without leaving, the ✕ dismisses. When new
          items arrive while you read, a &ldquo;N new notifications&rdquo; pill
          appears — tap to refresh.
        </p>
        <Fig src="notifications.png" narrow
          alt="The notifications inbox"
          caption="The inbox: priority borders, unread dots, and tap-through to the exact screen." />
        <p>
          <strong>Training</strong> shows your guards&rsquo; onboarding
          progress, grouped <strong>Overdue / stuck</strong>,{' '}
          <strong>Due soon</strong>, <strong>On track</strong>,{' '}
          <strong>Complete</strong> (folded until you tap <strong>Show</strong>),
          each card with its progress (&ldquo;60% · 3/5 modules&rdquo;). The states are computed — you can&rsquo;t edit them.
          When a guard is overdue or due soon, the training team can{' '}
          <strong>Nudge</strong> from the admin side: the follow-up alert comes
          to the site&rsquo;s supervisors — you — rather than to the guard
          directly.
        </p>
        <Fig src="training.png" narrow
          alt="The training compliance view"
          caption="Your guards' onboarding progress: overdue and due-soon guards first, each with their progress." />
      </>
    ),
  },

  // ── 12 ───────────────────────────────────────────────────────────────
  {
    id: 'faq',
    label: 'FAQ',
    body: (
      <>
        <dl className="space-y-3">
          <div>
            <dt className="font-medium text-gray-900">I missed the DAR deadline — is the day lost?</dt>
            <dd>No. You can keep saving as a draft indefinitely; nothing is deleted. Submitting past the deadline just asks you for a reason first — the button reads <strong>Submit DAR (late)</strong> — and admins are notified. Keep the roster accurate and submit as soon as you can.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Do I need to submit my own DAR?</dt>
            <dd>Yes — tap <strong>Submit DAR</strong> at the bottom of the page once the day is complete. Saving only keeps it as a draft; submitting is the signature, and it is what sends the day to payroll timekeeping. Keep it current all shift, then sign it before, or as close as you can to, the deadline.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Why can&rsquo;t I edit this DMC cell?</dt>
            <dd>The 🔒 &ldquo;Period closed&rdquo; badge means the payroll period is locked because it has been billed. Ask an admin to reopen it if a correction is genuinely needed.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Why is this guard still on my roster?</dt>
            <dd>Statuses only change through movements and requests. An approved leave takes effect on its <em>start date</em>, not on approval. A guard on temporary leave stays under <strong>Out Guards</strong> until they return (or are moved out permanently). If a guard shows On Duty but has an active out-movement on file, the roster shows an amber warning — re-file or re-acknowledge the movement.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">GPS won&rsquo;t capture on the inspection form.</dt>
            <dd>The error tells you which fix applies: allow location for the site in your browser settings, switch on location services, or move nearer a window — then tap Try again. GPS is required before submitting.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Where does the admin side see my work?</dt>
            <dd>Everything you file is visible: DARs on the admin DAR dashboard, inspection checks on the Compliance matrix and Findings worklist, sound-offs on the DMC, discrepancy justifications on the Crosscheck audits, movements and requests on their admin queues. Filing well is how your work gets seen.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Who do I contact when something is wrong in the app?</dt>
            <dd>Your admin / operations office. For data corrections (a wrong DAR row, a locked period, a stale DDO) use the in-app paths in this guide first — they leave an audit trail, which protects you.</dd>
          </div>
        </dl>
      </>
    ),
  },
]
