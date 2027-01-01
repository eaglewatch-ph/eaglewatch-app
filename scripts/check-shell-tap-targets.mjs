#!/usr/bin/env node
// Guard against a new interactive element that is not finger-sized on a phone,
// across the app shell chrome and the two phone-first portals.
//
// The shell chrome — the top bar, the nav drawer and its rows, the notification
// bell and its popover — is the one surface EVERY role touches on EVERY page,
// and it is the surface a phone user hits first. PR #940 took it to 44px with
// the shared `TAP` / `TAP_ICON` constants in `lib/ui/tap-target.ts`; PR #942
// then found the bell's own title button had been missed and was still a 36px
// target inside a 139px row. Nothing but a human reading the diff was stopping
// the next one, so: every interactive element in the files below must reference
// a `TAP*` constant, or say in place why it doesn't.
//
// The guard-portal and SA-portal files were added in the 44px portal sweep.
// Those are the surfaces the app is actually used from a phone on: a guard
// files a sound-off standing at a post, an SA files an inspection standing in a
// McDonald's. The sweep found the majority of those routes have NO layout
// switch at all — they are single-column phone-first forms — which is why
// `TAP_ALWAYS` exists alongside the breakpoint-scoped variants.
//
// This is deliberately an ALLOWLIST, not a tree walk. `tap-target.ts` is
// explicit that the right breakpoint is per-LAYOUT, so a repo-wide version of
// this check would be wrong, not merely noisy — it cannot know whether a given
// file's page swaps card-list for table at `sm`, `md`, `lg`, or never.
//
// That argument is about the whole repo, and there is one place it does not
// hold: inside `app/dashboard/admin/**` every page renders in the admin shell,
// whose switch is `md`, so the breakpoint question has ONE answer for all of
// them. Those sections are therefore listed by DIRECTORY (ADMIN_SECTION_DIRS),
// which is what makes a new file added to one of them checked on the day it
// lands rather than the day somebody remembers this list exists. Everywhere
// else, coverage is still opt-in per file: a file not listed is NOT checked.
//
// The guard asks TWO questions of every element it finds. The first is "does
// this carry a `TAP_*` constant". The second — see the `wrong` accumulator
// below — is "is it the RIGHT one for this tag", because a wrong constant is
// worse than a missing one: the missing one is red. Three ways a fix passes the
// first question and still leaves the control broken on a phone:
//   * `TAP_MD` on a native `<select>`: WebKit ignores `min-height` on one and
//     discards the padding with it, leaving ~23px — SMALLER than the 36px it
//     started at — while Chromium reports 44px.
//   * `TAP_MD` on an `<a>`: a non-replaced inline box ignores `min-height`
//     outright. Measured 18.84px.
//   * `TAP_MD` on a `<th>`/`<td>` that takes the tap itself — a sortable
//     header. A table-cell's height is decided by the table layout algorithm,
//     which honours `height` as a MINIMUM and ignores `min-height`. Measured in
//     WebKit at 390 against a real `<table>`: 29px bare, 29px with `TAP_MD`,
//     45px with `h-11`. This one had already SHIPPED (#1025 sized three headers
//     in `non-conforming-tags/` that way); `TAP_CELL_MD` is what lands.
//   * a constant that is misspelled or never imported: `undefined` interpolates
//     to nothing, emits no CSS, and satisfies `HAS_TAP` from the class string.
// Deliberately NOT listed, and deliberately not swept:
//   - the desktop-only SA analytics surfaces (`mcdonalds/stores` + its
//     import/reconcile queues, `*/manhour-deviation`, `*/dtr`,
//     `*/noncompliance`) — wide reconciliation grids and keyboard-driven
//     (j/k/Enter) admin queues, with no phone layout to size for;
//     (the shared pickers those pages render through USED to be listed here as
//     "need their own decision" — that decision is made, see
//     SHARED_PICKER_FILES below. `components/ui/button.tsx` remains out,
//     because `Button` really is a primitive whose size is chosen at each call
//     site by a `size` variant — which is why `Button` is checked AT those call
//     sites, by `INTERACTIVE`. `components/ui/dropdown-menu.tsx` used to be
//     excluded for the same stated reason and it was simply WRONG: its item
//     components have no size axis at all. It is now covered — see
//     PRIMITIVE_FILES.)
//   - `components/store-shifts/StoreShiftsClient.tsx` (McDonald's) and its Planet Sports
//     sibling `components/store-shifts/PsStoreShiftsClient.tsx`
//     specifically — both DO have a phone layout now (a `md:hidden` card list
//     + mobile sort control alongside the dense desktop table), and every
//     control in that mobile view is hand-sized against `TAP*` already. They
//     stay off this allowlist anyway because the guard checks per FILE, not
//     per layout: each file also carries the intentionally dense desktop
//     table (sortable `<th>`s, inline filter/funnel icon buttons, the SA-chip
//     filter button) that is never reached from a phone and must not be
//     forced to 44px. A per-file guard can't tell "this element renders
//     inside `md:hidden`" from "this element renders inside `hidden
//     md:block`" — so listing either file would flag its desktop table's
//     compact controls as violations.
//
// A control is not a tag name. Besides the tag passes, the guard reports:
//   - any lowercase tag carrying a POINTER handler or an interactive ARIA role
//     (`<td onClick>`, `<tr onClick>`, `<div role="button">`) — a handler whose
//     entire body is `e.stopPropagation()` is not a control and is skipped;
//   - a short list of component controls whose size is a CALL-SITE choice
//     (`AlertDialogAction`/`Cancel`, `Toggle`/`ToggleGroupItem` — all four take
//     a real `size` prop, and every value of it is under 44px), plus the Radix
//     controls inside the primitives whose size is fixed in their own file
//     (PRIMITIVE_FILES);
//   - a Radix trigger (`DropdownMenuTrigger` and its five siblings) rendered
//     WITHOUT `asChild` — with no child to adopt, Radix renders its own bare
//     `<button>`, so there is no tag at the call site for the passes above to
//     find and no primitive file to fix it in. `CardMenu`'s `⋯` was one, at
//     ~20px, and the other 61 trigger call sites in the tree all pass
//     `asChild` — a missing prop is not a thing a reviewer spots.
// See `scripts/lib/tap-target-matchers.mjs` for why those are four different
// matchers and not one.
//
// Opting out: put `tap-ok: <reason>` inside the tag or on one of the few lines
// above it. Reason mandatory — and since #1086, in one place, CHECKED. A marker
// on a queue page that a phone can switch into table view may not justify
// itself by claiming a phone never gets there; see the phone-reachable
// queue-column pass near the bottom of this file. Legitimate cases exist and
// are common in the portals — a control inside a dense `<td>` whose row must not grow, a
// `hidden md:block` desktop-only wrapper, a stretched `absolute inset-0`
// overlay whose card is the real target, a full-screen backdrop, an inline
// prose link mid-sentence, a fixed-size iOS-style toggle switch.
//
// Run locally: `npm run lint:tap` (also wired into CI via static-guards.yml).
import { readFileSync, existsSync, readdirSync } from 'node:fs'

// The shell chrome. A file that stops being shell chrome should be removed
// here; a new one must be added, or it is simply not covered.
const SHELL_FILES = [
  'app/dashboard/layout.tsx',
  'components/nav/ShellTopBar.tsx',
  'components/nav/MobileNavContext.tsx',
  'components/nav/SidebarShell.tsx',
  'components/nav/Sidebar.tsx',
  'components/nav/NavItem.tsx',
  'components/nav/NavGroup.tsx',
  'components/nav/AccountMenu.tsx',
  'components/nav/SignOutMenuItem.tsx',
  // The McDonald's / Planet Sports section tab bars: no layout switch (the bar
  // scrolls sideways at every width), so `TAP_ALWAYS` + `inline-flex` on the `<a>`.
  'components/nav/McDonaldsTabBar.tsx',
  'components/nav/PlanetSportsTabBar.tsx',
  'components/admin/AdminNotificationBell.tsx',
  'components/offline/QueuePendingBadge.tsx',
]

// The guard portal — every route a guard reaches, all of it phone-first.
const GUARD_PORTAL_FILES = [
  'app/dashboard/reports/guard/page.tsx',
  'app/dashboard/reports/guard/arrival/page.tsx',
  'app/dashboard/reports/guard/arrival/ConfirmArrivalForm.tsx',
  'app/dashboard/reports/guard/soundoff/page.tsx',
  'app/dashboard/reports/guard/soundoff/GuardSoundoffFilters.tsx',
  'app/dashboard/reports/guard/soundoff/GuardSoundoffBulk.tsx',
  'app/dashboard/reports/guard/soundoff/SessionRow.tsx',
  'app/dashboard/reports/guard/soundoff/DeleteSoundoffButton.tsx',
  'app/dashboard/reports/guard/soundoff/new/NewGuardSoundoffForm.tsx',
  'app/dashboard/reports/guard/soundoff/[id]/page.tsx',
  'app/dashboard/reports/guard/soundoff/[id]/edit/page.tsx',
  'app/dashboard/reports/guard/soundoff/[id]/edit/EditGuardSoundoffForm.tsx',
  'app/dashboard/reports/guard/uir/page.tsx',
  'app/dashboard/reports/guard/uir/GuardUirList.tsx',
  'app/dashboard/reports/guard/uir/new/GuardUirNewForm.tsx',
  'app/dashboard/reports/guard/uir/[id]/page.tsx',
  'app/dashboard/reports/guard/uir/[id]/GuardUirReviseForm.tsx',
  // The in-app Guard Guide (pages, block renderer + template card).
  'app/dashboard/reports/guard/guide/page.tsx',
  'app/dashboard/reports/guard/guide/[sectionId]/page.tsx',
  'components/guard-guide/GuideBlocks.tsx',
  'components/guard-guide/TemplateCard.tsx',
  'components/guard-guide/icons.tsx',
  'components/guard-guide/blocks/BlockTitle.tsx',
  'components/guard-guide/blocks/CalloutBlock.tsx',
  'components/guard-guide/blocks/Checklist.tsx',
  'components/guard-guide/blocks/ContactsBlock.tsx',
  'components/guard-guide/blocks/LinkBlock.tsx',
  'components/guard-guide/blocks/QuoteBlock.tsx',
  'components/guard-guide/blocks/RulesBlock.tsx',
  'components/guard-guide/blocks/StepsBlock.tsx',
  'components/guard-guide/blocks/TableBlock.tsx',
  'components/guard-guide/blocks/TextBlock.tsx',
]

// The SA portal — the field-filing and review surfaces an SA works from a
// phone. The analytics/reconciliation routes are excluded, see the note above.
const SA_PORTAL_FILES = [
  // Critical incidents
  'app/dashboard/reports/securityassistant/critical-incident/page.tsx',
  'app/dashboard/reports/securityassistant/critical-incident/CiShareLinkDialog.tsx',
  'app/dashboard/reports/securityassistant/critical-incident/RecipientGroupToggles.tsx',
  'app/dashboard/reports/securityassistant/critical-incident/new/SACriticalIncidentForm.tsx',
  'app/dashboard/reports/securityassistant/critical-incident/[id]/CriticalIncidentDetail.tsx',
  'components/reports/AssignOwnerDialog.tsx',
  'components/reports/UirsBeforeCard.tsx',
  'components/reports/RatingAnchorsPopover.tsx',
  'components/reports/RatingSelector.tsx',
  // Detachment + other-activity inspections
  'app/dashboard/reports/securityassistant/inspection/InspectionShareLinkDialog.tsx',
  'app/dashboard/reports/securityassistant/inspection/det/page.tsx',
  'app/dashboard/reports/securityassistant/inspection/det/new/SAInspectionDetForm.tsx',
  'app/dashboard/reports/securityassistant/inspection/det/[id]/InspectionDetDetail.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/page.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/OtherActivitiesDashboard.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/OtherActivitiesFilterBar.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/CsvExportButton.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/RowActions.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/new/page.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/new/OtherActivityForm.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/[id]/page.tsx',
  'app/dashboard/reports/securityassistant/inspection/other/[id]/edit/page.tsx',
  // Shared SA notice (switches at `sm`, not `md` — see TAP_SM)
  'app/dashboard/reports/securityassistant/_shared/UnmatchedSoundoffsNotice.tsx',
  // Dashboard (store-shifts) phone components — the date bar, trend card and SA workload cards
  'components/store-shifts/DateRangeBar.tsx',
  'components/store-shifts/ShiftTrendCard.tsx',
  'components/store-shifts/SaWorkloadTable.tsx',
  // McDonald's field surfaces
  'app/dashboard/reports/securityassistant/soundoff/inspection/mcdonalds/page.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/inspection/DateFilter.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/inspection/new/SAInspectionSPForm.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/inspection/[id]/InspectionDetail.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/inspection/[id]/InspectionDeleteButton.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/manpower/page.tsx',
  'components/reports/ManpowerCollapse.tsx',
  // The Sound-off board of both clients
  'app/dashboard/reports/securityassistant/_shared/board/SoundoffBoard.tsx',
  'app/dashboard/reports/securityassistant/_shared/board/BoardTiles.tsx',
  'app/dashboard/reports/securityassistant/_shared/board/StoreCard.tsx',
  'app/dashboard/reports/securityassistant/_shared/board/ShiftCell.tsx',
  'app/dashboard/reports/securityassistant/_shared/board/GuardLine.tsx',
  'app/dashboard/reports/securityassistant/_shared/board/DayOffPanel.tsx',
  'app/dashboard/reports/securityassistant/_shared/board/FileForGuardDialog.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/exam-summary/ExamSummaryClient.tsx',
  // Planet Sports field surfaces
  'app/dashboard/reports/securityassistant/planet-sports/inspection/DateFilter.tsx',
  'app/dashboard/reports/securityassistant/soundoff/inspection/planet-sports/page.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/inspection/new/SAInspectionSPForm.tsx',
  'components/reports/inspection/VisitLockBanner.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/inspection/[id]/InspectionDetail.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/inspection/[id]/InspectionDeleteButton.tsx',
  'app/dashboard/reports/securityassistant/soundoff/inspection/planet-sports/detachments/page.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/inspection/det/new/SAInspectionDetForm.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/inspection/det/[id]/PsDetInspectionDetail.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/inspection/det/[id]/PsDetInspectionDeleteButton.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/manpower/page.tsx',
  // SA sound-off
  'app/dashboard/reports/securityassistant/soundoff/(tabs)/page.tsx',
  'app/dashboard/reports/securityassistant/soundoff/SoundoffDashboard.tsx',
  'app/dashboard/reports/securityassistant/soundoff/new/NewSASoundoffForm.tsx',
  'app/dashboard/reports/securityassistant/soundoff/new/TodayLockBanner.tsx',
  'app/dashboard/reports/securityassistant/soundoff/[id]/page.tsx',
  'app/dashboard/reports/securityassistant/soundoff/[id]/edit/page.tsx',
  'app/dashboard/reports/securityassistant/soundoff/[id]/edit/EditSASoundoffForm.tsx',
  'components/nav/SoundoffInspectionTabBar.tsx',
  'components/nav/SoundoffInspectionHeader.tsx',
  // SA payroll (the grid's dense ledger cells are `tap-ok`'d in place)
  'app/dashboard/reports/securityassistant/payroll/page.tsx',
  'app/dashboard/reports/securityassistant/payroll/PickerBar.tsx',
  'app/dashboard/reports/securityassistant/payroll/PayrollGrid.tsx',
  'app/dashboard/reports/securityassistant/payroll/print/PayrollPrintView.tsx',
  'app/dashboard/reports/securityassistant/payroll/stats/page.tsx',
  'app/dashboard/reports/securityassistant/payroll/stats/StatsPickerBar.tsx',
  'app/dashboard/reports/securityassistant/payroll/stats/StatsView.tsx',
  'app/dashboard/reports/securityassistant/payroll/stats/SaDetailView.tsx',
  'app/dashboard/reports/securityassistant/payroll/stats/StatsTable.tsx',
  'app/dashboard/reports/securityassistant/payroll/stats/TrendsSection.tsx',
  'app/dashboard/reports/securityassistant/payroll/stats/IdleGapsDialog.tsx',
  // UIR review
  'app/dashboard/reports/securityassistant/uir/UirApprovalClient.tsx',
  'app/dashboard/reports/securityassistant/uir/UirDecisionBar.tsx',
  'app/dashboard/reports/securityassistant/uir/UirReviewForm.tsx',
  'app/dashboard/reports/securityassistant/uir/UirViewSheet.tsx',
  'app/dashboard/reports/securityassistant/uir/UirDetailCopyButtons.tsx',
  'app/dashboard/reports/securityassistant/uir/UirShareLinkDialog.tsx',
  'app/dashboard/reports/securityassistant/uir/UirColumnControls.tsx',
  'app/dashboard/reports/securityassistant/uir/[id]/page.tsx',
  'app/dashboard/reports/securityassistant/uir/[id]/UirDeleteButton.tsx',
  'app/dashboard/reports/securityassistant/uir/[id]/UirReassignButton.tsx',
  'app/dashboard/reports/securityassistant/uir/approved/ApprovedUirDashboard.tsx',
  'app/dashboard/reports/securityassistant/uir/compliance/UirComplianceDashboard.tsx',
  'app/dashboard/reports/securityassistant/uir/guards/[guardId]/day/[date]/page.tsx',
  'app/dashboard/reports/securityassistant/uir/guards/[guardId]/day/[date]/StackedUirEditor.tsx',
  'app/dashboard/reports/securityassistant/uir/guards/[guardId]/history/page.tsx',
]

// The shared pickers and field wrappers the portal forms render THROUGH.
//
// These were deliberately excluded from the first two sweeps (see the note
// above) because they serve admin surfaces too, and the file-by-file "which
// breakpoint does THIS page switch at" question has no answer for a component
// with 40 call sites. That decision has since been made and is written down in
// `lib/ui/tap-target.ts` under SHARED COMPONENTS: a shared picker defaults to
// the `_MD` variant, because `md` is the app shell's own switch and therefore
// the width below which every surface that renders one is a phone. So they are
// covered here now.
//
// This is the highest-leverage group in the whole allowlist and also the one
// with the worst blind spot before it existed: `GuardSoundoffFilters.tsx` has
// been on the guard-portal list since the portal sweep and imports `TAP_MD`
// itself, yet all three of its controls were 40px, because they are
// `<SearchableSelect>` tags — a component, invisible to the `INTERACTIVE` and
// `FIELD` regexes. A file can be covered, pass, and still ship a short target
// if what it renders is a component rather than a tag.
const SHARED_PICKER_FILES = [
  'components/SearchableSelect.tsx',
  // The managed option-list combobox and its manage dialogs (Task 3 of managed-combobox; Task 4c
  // adds RecentChangesDialog.tsx; Task 8c1 adds ManagedRow.tsx, the extracted row). Not a layout-switched surface: phone-first like SearchableSelect.
  'components/ManagedCombobox.tsx',
  'components/managed-combobox/ManageDialogs.tsx',
  'components/managed-combobox/ManagedRow.tsx',
  'components/managed-combobox/OptionListCombobox.tsx',
  'components/managed-combobox/RecentChangesDialog.tsx',
  'components/pickers/DetachmentPicker.tsx',
  'components/pickers/EmployeePicker.tsx',
  'components/reports/DetachmentPicker.tsx',
  'components/reports/GuardPicker.tsx',
  'components/reports/SaFilterSelect.tsx',
  'components/reports/PhotoInput.tsx',
  // Not pickers, but the same shape of problem and found the same way: shared
  // controls a portal page renders, invisible to the per-page allowlist until
  // the WebKit smoke measured them. PageSizeSelect was a 23px <select> on an
  // iPhone (the min-height trap, in a file nothing had ever checked),
  // InstallPrompt's dismiss a 24px X on a banner that covers the screen, and
  // LocationCapture's 'Try again' a 16px link that is the ONLY way to recover a
  // failed GPS capture on a filing form.
  'components/PageSizeSelect.tsx',
  'components/pwa/InstallPrompt.tsx',
  'components/reports/LocationCapture.tsx',
  // Shared list-surface chrome the portals render. All three were measured
  // short on an iPhone: the Cards/Table toggle at 36px, PeriodFilterChips'
  // presets at a deliberate-looking `min-h-[36px]` (8px is not a rounding
  // error), and — the sharpest one — MobileSortControl, an `md:hidden` select
  // that can ONLY ever be touched by a thumb, sized with a `min-h` WebKit
  // ignores on a select entirely.
  'components/ui/ViewToggle.tsx',
  'components/PeriodFilterChips.tsx',
  // The post-inspection question renderer. It is the SA/supervisor filing form
  // itself (`supervisors-portal/inspections/file`), filled standing on a post,
  // and it is the only file in the tree that renders `ToggleGroupItem` on a
  // phone-first surface — which is what makes the new `INTERACTIVE_COMPONENT`
  // entry a live matcher instead of an inert one. Every control in it was
  // already hand-sized to 44px by its author; the sweep only spelled the
  // segmented control's `h-11` as `TAP_ALWAYS` (this form has no layout switch)
  // so the intent is greppable, and `tap-ok`'d the disabled photo placeholder.
  'components/post-inspections/InspectionFormRenderer.tsx',
  // The two dashboard cards that render a bare <Switch> — an 18.4px pill, and
  // the smallest live control on a surface a phone opens first. Listed because
  // the Switch fix is a CALL-SITE decision (see INTERACTIVE_COMPONENT), and a
  // call-site fix that no group covers can be deleted without anything noticing.
  // Their other nine controls were short too and were swept with them.
  'components/dashboard/ArrivalSoundoffSection.tsx',
  'components/dashboard/DarEnrollmentSection.tsx',
  // The DAR submit bar — the one control that signs a day into payroll, on a
  // surface only ever opened on a phone in the field. It was written WITH
  // TAP_MD, and the guard still reported "clean" for it, because nothing under
  // components/dar/ was on this list: the pass was vacuous. Listed so a future
  // edit that drops TAP_MD is actually caught.
  'components/dar/DarSubmitBar.tsx',
  // The DAR encoding screen itself — phone-only, in the field. Every control
  // on it was under 44px (a guard was picked from a 29px <select>) and the
  // guard could not see the file to say so.
  'components/dar/DARMobileCards.tsx',
]

// The shared admin queue-page shell — the WHOLE folder, not a sample of it.
//
// `components/admin/queue-page/` is one component: a consumer builds a
// `QueuePageConfig` and renders `<QueuePageShell>`, and the ~10 admin queue
// pages that do (Guard Movement, Guard Requests, Manpower Deviation,
// Detachments, Employees, Training Dashboard/Refreshers, Website Leads,
// Augmentation Reports, the Accessibility tabs) get every file below whether
// they asked for it or not. Fixing four of them and leaving twenty-four
// unguarded is how the #980 sort-header fix — 12 x 24px headers taken to 44px
// across those pages — ended up with nothing watching it.
//
// The whole folder is listed, including the files that currently render no
// interactive tag at all (the two contexts, PullToRefresh, GuardThumbnail,
// SLAMetricStrip, SortIndicator, StatusPill). Coverage here is opt-in per
// FILE, so listing them now is what makes the first `<button>` someone adds to
// one of them covered on the day it lands rather than on the day somebody
// remembers this list exists.
//
// `TAP_MD` throughout, per the SHARED COMPONENTS rule in `lib/ui/tap-target.ts`
// — the shell's own layout switch is `md` (`hidden md:block` desktop table
// paired with an `md:hidden` card list), so below it every consumer is a phone.
// Three files needed something else and the reason is written in place:
//   - StatusSection's three bulk-select checkboxes take `TAP_SLOP_MD` on the
//     wrapping <label> — the select column is pinned `w-8` by a <colgroup>
//     shared across every section's table, so growing the box would misalign
//     the header against the rows beneath it.
//   - PaginationFooter's per-page control is a native <select>: `TAP_SELECT_MD`
//     (`h-11`), because WebKit ignores min-height on a select and discards its
//     padding — it was a 23px control on an iPhone. Same answer as the sibling
//     `components/PageSizeSelect.tsx`.
//   - CalendarGrid's day header is `tap-ok`'d: it is one column of an 18px-per-
//     day grid, and a 44px hit slop over an 18px column overlaps its
//     neighbours, which are themselves targets.
//
// 🚨 SortControl looks desktop-only and is not. QueuePageShell wraps it in
// `hidden md:contents`, which would make a `TAP_MD` inert there — but the
// Discipline Cases explorer renders the same component unwrapped at every
// width. A "desktop-only" opt-out on it would have been false, in the same way
// #972's was true of the neighbour rather than the file. Read every call site
// before writing that reason.
const QUEUE_SHELL_FILES = [
  'components/admin/queue-page/BulkActionBar.tsx',
  'components/admin/queue-page/BulkFilterConfirmDialog.tsx',
  'components/admin/queue-page/BulkResultDialog.tsx',
  'components/admin/queue-page/BulkSelectionContext.tsx',
  'components/admin/queue-page/CalendarGrid.tsx',
  'components/admin/queue-page/CalendarTab.tsx',
  // The toolbar four, swept in #994 and moved here from SHARED_PICKER_FILES so
  // the folder is one group. All four shipped the same 34px `px-3 py-1.5
  // text-sm` trigger, and none is wrapped `hidden md:block` — which is what
  // makes them different from the bespoke UirColumnControls next door (whose
  // `tap-ok:` opt-outs are genuine: its one call site DOES wrap it
  // desktop-only). ColumnControls' and SavedViews' popover interiors are
  // covered too, because a 44px trigger opening a popover of 24px rows moves
  // the problem rather than fixing it.
  'components/admin/queue-page/ColumnControls.tsx',
  'components/admin/queue-page/EmptyStateHero.tsx',
  'components/admin/queue-page/ExportCsvButton.tsx',
  'components/admin/queue-page/FilterBar.tsx',
  'components/admin/queue-page/FlagWithReasonDialog.tsx',
  'components/admin/queue-page/GuardThumbnail.tsx',
  'components/admin/queue-page/KeyboardShortcutLayer.tsx',
  'components/admin/queue-page/MobileSortControl.tsx',
  'components/admin/queue-page/PaginationFooter.tsx',
  'components/admin/queue-page/PullToRefresh.tsx',
  'components/admin/queue-page/QueueOptimisticContext.tsx',
  'components/admin/queue-page/QueuePageShell.tsx',
  'components/admin/queue-page/ResultSummary.tsx',
  'components/admin/queue-page/SLAMetricStrip.tsx',
  'components/admin/queue-page/SavedViews.tsx',
  'components/admin/queue-page/SelectAllMatchingBanner.tsx',
  'components/admin/queue-page/SortControl.tsx',
  'components/admin/queue-page/SortIndicator.tsx',
  'components/admin/queue-page/StatusInlineSelect.tsx',
  'components/admin/queue-page/StatusPill.tsx',
  'components/admin/queue-page/StatusSection.tsx',
  'components/admin/queue-page/SwipeActionsRow.tsx',
]

// The HR Experience page. Not a portal, but the owner reads it on a phone and
// every one of its controls measured short there — 24px sparkline "expand"
// buttons, a 23px compare pill, 26px CSV links. Its layout switches at `lg`
// (KPI strips go `grid-cols-2 → lg:grid-cols-6`, the chart grid `grid-cols-1
// → lg:grid-cols-2`), so these files use `TAP_LG`, not the `TAP_MD` the
// portals default to.
const EXPERIENCE_FILES = [
  'app/dashboard/admin/human-resources/experience/ExperienceFilterBar.tsx',
  'app/dashboard/admin/human-resources/experience/ExperienceCharts.tsx',
  'app/dashboard/admin/human-resources/experience/ExperienceTables.tsx',
  'app/dashboard/admin/human-resources/experience/InteractiveSparkline.tsx',
  'app/dashboard/admin/human-resources/experience/MilestoneCard.tsx',
  'app/dashboard/admin/human-resources/experience/MilestoneTierList.tsx',
]

// The shadcn/Radix primitives whose control size is fixed IN THE PRIMITIVE.
//
// The docblock at the top of this file used to say `components/ui/button.tsx`
// and `components/ui/dropdown-menu.tsx` were both out of scope, "because they
// are primitives whose size is chosen at every call site by a variant prop."
// That reason is true of `Button` and false of `DropdownMenuItem`, and nobody
// noticed because the guard could not see a component tag to begin with:
//
//   * `Button` really does have a size axis (`xs`/`sm`/`default`/`lg`), so the
//     call site chooses, and `Button` is checked AT call sites — it is in
//     `INTERACTIVE` for exactly that reason.
//   * `DropdownMenuItem` has a `variant` prop, but it selects a COLOUR
//     (default/destructive). There is no size axis. All 103 call sites across
//     22 files get the same `px-2 py-1.5 text-sm` — ~32px — and 100 of them
//     pass no `className` at all. `SelectItem` is the same shape (31 sites,
//     `py-1.5 text-sm`).
//
// So these two are fixed once, in the primitive, with the `_MD` variant per the
// SHARED COMPONENTS rule in `lib/ui/tap-target.ts` — 44px below `md`, byte-
// identical to today from `md` up, so no desktop menu changes. Listing the
// FILES is what keeps that fix from being silently deleted later; listing the
// 103 call sites instead would demand a prop at each one to re-state a decision
// the primitive already makes correctly, and would still miss every call site
// outside the allowlist.
//
// Matched by `PRIMITIVE_CONTROL` (the dotted Radix names), not by the tag
// regexes — neither file contains a single `button` / `a` / `input` / `select`
// tag, so nothing else here changes.
//
// `TabsTrigger` (~35px, 11 sites) and `CommandItem` (~32px, 1) joined after
// `components/cards/` landed. Neither has a size prop, and both are ordinary
// boxes, so they take `TAP_MD` and simply grow, reverting at `md`. TabsTrigger
// came with a coupling worth naming: it is `h-[calc(100%-1px)]` and fills
// `TabsList`, so a min-height on the trigger ALONE overflows the list's `h-9`
// track — the LIST goes `h-auto` below `md` and the trigger's percentage height
// then resolves to auto, which is what lets the min-height bite. (The
// symmetric-looking `h-auto md:h-[calc(100%-1px)]` on the trigger was tried and
// measured: the `md:` half outranks a call site's plain `h-6`, and
// supervisors-portal/manhour-audits' four triggers went 24.98px -> 29px on
// DESKTOP. A phone-only check would have shipped it.)
//
// 🚨 `Checkbox` and `Switch` are deliberately NOT here, and the reason is the
// most useful thing this pass found. Both are sub-44px with no size axis, so
// the #1007 test says "fix the primitive" — that was implemented, measured, and
// reverted. A 16px glyph can only be fixed by a hit slop, and a 44px slop is
// only SAFE where the page keeps 28px clear around the control: below that two
// slops overlap, and at the 2px `space-y-0.5` guard-movement's
// TypesFilterPopover ships, the upper checkbox stops owning its own visible
// box — a tap on it toggles its neighbour. That is a worse bug than the 16px
// target. Whether 44px is available is a fact about the surrounding layout,
// which a primitive cannot see, so these two are matched at their CALL SITES by
// `INTERACTIVE_COMPONENT` instead. Measured table: `lib/ui/tap-target.ts`,
// trap 5.
//
// The ones with a real size axis are also matched at the call site — `Toggle`
// and `ToggleGroupItem` by `INTERACTIVE_COMPONENT`, `SelectTrigger` by `FIELD`,
// `AlertDialogAction`/`Cancel` already were.
//
// 🔜 Still uncovered: the ~43 Checkbox/Switch call sites themselves. All but
// the two dashboard cards fixed here are on admin pages that are on no group
// above, so the matcher entry is inert for them today. Each needs its own
// layout decision (give the row 28px of clearance, or leave it) — see the
// audit written up with this PR; the spacings that fail are the ordinary
// 8-16px ones, so this is measurement work, not a sweep.
// `dialog.tsx` and `sheet.tsx` joined the four above in the overlay sweep, and
// they are the clearest case yet for the ALLOWLIST being a coverage gap rather
// than a matcher bug. Their ✕ is a `<DialogPrimitive.Close>` — a dotted member
// expression, which no tag pass can see — carrying a className of opacity, a
// focus ring, and no box: `[&_svg]:size-4` around an `XIcon`, shrink-wrapped,
// roughly a 16px target in the corner of every dialog and every sheet the app
// renders. Both files sat outside every list, so the guard had never opened
// either one, and PRIMITIVE_CONTROL had never been taught the two names. BOTH
// had to change; listing the files alone would have scanned them and found
// nothing, which is the failure this guard exists to stop reporting as ✔.
//
// `TAP_ICON_MD` to match the four above and the SHARED COMPONENTS rule: these
// are used from every surface in the app, phone portals included, and `md` is
// the switch every one of those layouts uses. `inline-flex items-center
// justify-center` goes with it — the Radix `<button>` is a shrink-wrapped
// inline-block, so `min-w-[44px]` would otherwise widen the box and leave the
// icon pinned to its left edge rather than centred in the new target.
const PRIMITIVE_FILES = [
  'components/ui/dropdown-menu.tsx',
  'components/ui/select.tsx',
  'components/ui/tabs.tsx',
  'components/ui/command.tsx',
  'components/ui/dialog.tsx',
  'components/ui/sheet.tsx',
]

// The shared card surfaces — the PHONE HALF of every list in the app.
//
// `MobileCard` is the component #1007's two new passes were built for and the
// one they still could not see, because coverage is per FILE and this file was
// on no list: a `<div role="button" tabIndex={0}>` with no `min-h` at all.
// `StatusSection` renders it as the phone half of every queue page, and
// `ResponsiveTable` renders it as the phone half of 14 more admin tables — so
// this is the same "one component, many pages" shape as QUEUE_SHELL_FILES, and
// the same reason to list the folder rather than a sample of it.
//
// `TAP_MD` throughout, per the SHARED COMPONENTS rule in `lib/ui/tap-target.ts`:
// `ResponsiveTable`'s own uncontrolled layout switch IS `md` (`md:hidden` card
// list paired with `hidden md:block` table), and `StatusSection`'s is too.
//
// 🚨 `ResponsiveTable`'s `<tr onClick>` is NOT desktop-only, for the same reason
// `SortControl` wasn't in #1004: the `hidden md:block` wrapper only applies in
// the UNCONTROLLED mode. `ArrivalComplianceClient` passes a `view` prop driven
// by the user's Cards/Table toggle, so a phone user who picks Table gets the
// `<tr>` at 390px. Read the `view` prop before writing a desktop-only reason.
//
// `CardMenu` is here and not with the dashboard cards it decorates because it
// is the `actions` slot MobileCard renders, and because it is the one place in
// the tree where the "who chooses the size" question has a THIRD answer: it is
// the only one of 22 `<DropdownMenuTrigger>` call sites that omits `asChild`,
// so Radix renders its own bare `<button>` and the size falls to the call
// site's className — which was `px-1.5 py-0.5 leading-none`, a ~20px target.
// See RADIX_TRIGGER in scripts/lib/tap-target-matchers.mjs. Its two wrapper
// siblings (`CardExportMenu`, `ListExportMenu`) are deliberately NOT listed:
// they render `<CardMenu items={…}>` and nothing else, so they contain no size
// decision, and listing two arbitrary files out of `components/dashboard/`
// would imply that folder is covered when it is not.
//
// `components/cards/responsive-table/mapping.ts` is not listed for the same
// reason `components/admin/queue-page/bulk-selection.ts` isn't: it is a `.ts`
// module of types and pure helpers with no JSX to size.
const CARD_FILES = [
  'components/cards/MobileCard.tsx',
  'components/cards/CardFields.tsx',
  'components/cards/responsive-table/ResponsiveTable.tsx',
  'components/dashboard/CardMenu.tsx',
  // EWDS (#2788): the list-view card and the heading's phone action stack.
  'components/ui/list-card.tsx',
  'components/ui/page-heading.tsx',
  'components/ui/empty-state.tsx',
]

// The AWOL Notices **Review** tab and the two dialogs it opens. This is a
// working queue an admin clears from a phone — 180 candidates, each row
// carrying a select box, a confirm/dismiss pair and a hold-state deep link —
// and it predates the tap sweep entirely: every control on it measured under
// 30px (checkbox 13px, copy-link 18px, "Edit address" 21px, hold pill 24px,
// "Dismiss" 29px).
//
// Review, Active and Resolved — the three tabs that are working queues, plus
// the tab bar that switches between them and the dialogs their rows open.
//
// Addresses / Batch / Settings are deliberately NOT here. They are not row
// queues (Addresses is an import workbench, Batch is a weekly generate step,
// Settings is a form), they were not measured in this sweep, and the guard
// checks per FILE — listing them would claim a coverage that does not exist.
const AWOL_REVIEW_FILES = [
  'app/dashboard/admin/deployment/awol-notices/page.tsx',
  'app/dashboard/admin/deployment/awol-notices/ReviewConfirmClient.tsx',
  'app/dashboard/admin/deployment/awol-notices/active/ActiveNoticesClient.tsx',
  'app/dashboard/admin/deployment/awol-notices/active/RowActionsMenu.tsx',
  'app/dashboard/admin/deployment/awol-notices/active/AcknowledgeDialog.tsx',
  'app/dashboard/admin/deployment/awol-notices/resolved/ResolvedNoticesClient.tsx',
  'app/dashboard/admin/deployment/awol-notices/resolved/ResolvedRowActions.tsx',
  'components/nav/AwolNoticesTabBar.tsx',
  'components/awol/AddressEditDialog.tsx',
  'components/awol/LastDutyDateDialog.tsx',
  'components/awol/MarkReturnedDialog.tsx',
  'components/awol/FileDisciplineDialog.tsx',
]

// The 20 admin files the call-site sweeps touched — now covered whole.
//
// #1017 sized the 42 Checkbox/Switch call sites in these files and #1020 the
// Toggle / ToggleGroupItem / SelectTrigger ones, and BOTH deliberately left the
// files off this allowlist, because listing a file demands every control in it
// and there were 145 others. That is what this group is: those 145, swept, so
// the two fixes above are finally guarded rather than merely present. A
// call-site fix that no group covers can be deleted and nothing notices — the
// same argument that put `ArrivalSoundoffSection` / `DarEnrollmentSection` in
// SHARED_PICKER_FILES.
//
// These are 20 unrelated admin surfaces, not one component, so unlike
// QUEUE_SHELL_FILES or CARD_FILES this list is not "a folder". It is the exact
// set of files two prior PRs already changed — which is the honest boundary,
// and it is why `app/dashboard/admin/**` as a whole is still NOT covered.
//
// `_MD` throughout — `TAP_MD`, `TAP_ICON_MD`, `TAP_SELECT_MD`. Not because
// each of these 20 pages has its own `md` card/table swap (most have no swap at
// all), but because they all render inside the ADMIN SHELL, whose switch is
// `md` (drawer → static sidebar): below it every one of them is being read on a
// phone, and from `md` up they are dense desktop admin grids whose geometry
// must not move by a pixel. `TAP_ALWAYS` would be the per-page answer for a
// no-switch form, and it is the wrong one here — a 4px-taller row in a
// 12-column admin grid is a visible regression, which is the same trade-off
// `lib/ui/tap-target.ts` makes under SHARED COMPONENTS. It also keeps these
// files internally consistent with the `TAP_MD` #1017 and #1020 already put in
// them.
//
// 🚨 Three shapes in here are where a plausible fix is silently wrong, and each
// has a positive control in `e2e/tap-targets/callsite-harness/`:
//   - a native `<select>` takes `TAP_SELECT_MD` (`h-11`), never `TAP_MD`.
//     WebKit ignores `min-height` on a select AND discards its padding, so the
//     "fixed" control measures ~23px on an iPhone — smaller than the 36px it
//     started at — while Chromium reports 44px.
//   - an `<a>` is a non-replaced INLINE box, so `min-height` does not apply to
//     it at all. The pagination links in `reports-trash/TrashClient.tsx` and
//     the like need `inline-flex items-center` alongside the constant. A
//     `<button>` computes to inline-block and does not.
//   - `<Button asChild>` around a `<Link>` renders ONE element. The constant
//     goes on one of them and the other carries a `tap-ok:` naming it, or the
//     min-height is applied twice to the same box.
const ADMIN_CALLSITE_FILES = [
  'app/dashboard/admin/deployment/expiring-files/document-types/DocumentTypesManager.tsx',
  'app/dashboard/admin/deployment/guard-movement/calendar/TypesFilterPopover.tsx',
  'app/dashboard/admin/deployment/guard-movement/forms/rbtd/BasicInfoTab.tsx',
  'app/dashboard/admin/deployment/guard-movement/forms/rbtd/DisciplineEndorsementTab.tsx',
  'app/dashboard/admin/deployment/guard-movement/forms/rbtd/IasFormSheet.tsx',
  'app/dashboard/admin/deployment/guard-movement/forms/shared/ScreeningCriteria.tsx',
  'app/dashboard/admin/deployment/roster-builder/CandidateCard.tsx',
  'app/dashboard/admin/deployment/roster-builder/RosterBuilderClient.tsx',
  'app/dashboard/admin/human-resources/fit/FitGuardClient.tsx',
  'app/dashboard/admin/manhour/dar/DarAuditDrawer.tsx',
  'app/dashboard/admin/manhour/dar/DarDashboardTable.tsx',
  // The readiness banner's chips are the fix-it links for a site nobody can
  // encode. It was named here because `manhour` was not yet a covered section
  // and a new file under `dar/` was invisible to this guard unless listed —
  // which is how this banner first shipped "clean" without being looked at.
  // `app/dashboard/admin/manhour` IS in ADMIN_SECTION_DIRS as of the slice-5
  // sweep, so these three are now covered twice over; kept because the entry
  // costs nothing and records that they were sized before the section was.
  'app/dashboard/admin/manhour/dar/DarReadinessBanner.tsx',
  'app/dashboard/admin/notifications/settings/EmailSwitch.tsx',
  'app/dashboard/admin/notifications/settings/MasterPauseCard.tsx',
  'app/dashboard/admin/reports-trash/TrashClient.tsx',
  // Same story as the three `manhour/dar/` entries above, one slice later:
  // `app/dashboard/admin/reports` IS in ADMIN_SECTION_DIRS as of the slice-6
  // sweep, so these three are covered twice over. Kept for the same reason —
  // the entry costs nothing and records that they were sized before their
  // section was. (They are also why the slice-6 baseline was 131 controls
  // across 25 files out of 38 `.tsx`: these three were already clean.)
  'app/dashboard/admin/reports/post-inspections/[detachmentId]/AssignmentsEditor.tsx',
  'app/dashboard/admin/reports/post-inspections/[detachmentId]/GeneralCard.tsx',
  'app/dashboard/admin/reports/post-inspections/[detachmentId]/form/QuestionCard.tsx',
  'app/dashboard/admin/settings/admin-classifications/PermissionsMatrix.tsx',
  'app/dashboard/admin/settings/admin-classifications/UserEditSheet.tsx',
  // Third time, one slice later again: `app/dashboard/admin/training` IS in
  // ADMIN_SECTION_DIRS as of the slice-7 sweep, so this one is covered twice
  // over. Kept for the same reason as the `manhour/dar/` and `reports/`
  // entries above — it costs nothing and records that this file was sized
  // (in the #1017 Checkbox/Switch call-site sweep) before its section was.
  // It is also why the slice-7 baseline was 116 controls across 20 files out
  // of 38 `.tsx`: this one was already clean.
  'app/dashboard/admin/training/ModuleEditor.tsx',
]


// The admin sections covered WHOLE — by DIRECTORY, not by a list of paths.
//
// This is the first group in this guard that is not an allowlist of files, and
// the departure is deliberate. The docblock at the top argues an allowlist is
// right because the guard "cannot know whether a given file's page swaps
// card-list for table at `sm`, `md`, `lg`, or never." That is an argument
// about the WHOLE REPO, and it does not hold inside the admin app: every one of
// these pages renders in the ADMIN SHELL, whose switch is `md` (nav drawer
// below it, static sidebar above). `md` is the answer for all of them, which
// is the same reasoning ADMIN_CALLSITE_FILES already wrote down for the 20
// files #1017 and #1020 touched.
//
// Once the breakpoint question has one answer for a whole section, a file list
// buys nothing and costs the thing that matters: a NEW file added to
// `settings/` or `anomalies/` tomorrow is covered the day it lands instead of
// the day somebody remembers this list exists. Coverage stops being opt-in.
// That is the same argument QUEUE_SHELL_FILES makes by listing all 28 files of
// a folder including the 7 that render no interactive tag — this just stops
// paying for it by hand, across 236 files instead of 28.
//
// 🚨 ONE big domain section is still deliberately NOT here: `training`, 116
// more unfixed controls across 20 files — measured with this same matcher set,
// not estimated — and its own sweep. Adding a directory here without sweeping
// it first turns the guard red for everyone. Of the big sections swept so far,
// `deployment` was the largest (494 controls / 99 files), `clients` the second
// (486 / 77), `human-resources` the third (444 / 88), `manhour` the fourth
// (261 / 45) and `reports` the fifth (160 / 35, across TWO folders — see
// below); all five are swept and listed below.
//
// 🚨 A section here is a DIRECTORY, which is not the same thing as an RBAC
// section. Audit coverage from `sections.ts`, not from the folder tree — a
// census that walks `app/dashboard/admin/**` cannot see a route group, and two
// keys already have more URL prefixes than they have directories.
//
// `human-resources` has two, and both are covered:
//
//   /dashboard/admin/human-resources    — the directory listed below
//   /dashboard/admin/non-conforming-tags — already covered, listed below in its
//       own right (swept in #1025, and its three `TAP_MD`-on-a-`<th>` headers
//       corrected in #1027). Gated on `human-resources` while living in its own
//       folder. No gap.
//
// `manhour` has one, and it IS the directory listed below — but the section
// is not the only RBAC key served out of that folder:
//
//   /dashboard/admin/manhour      — the directory listed below
//   /dashboard/admin/manhour/dmc  — gated on its own `manhour-dmc` key
//       (nested-gate semantics: viewing needs BOTH `manhour` from the parent
//       layout and `manhour-dmc` from its own). A second key over a SUBSET of
//       the same prefix, so the directory walk covers it either way — the
//       shape to watch for is the opposite one, a key whose prefix points
//       OUTSIDE the folder. Checked, and there is none: no route group serves
//       a `/dashboard/admin/manhour*` URL from elsewhere in `app/`.
//       (`/dashboard/reports/securityassistant/*/manhour-deviation` is a
//       different key, `reports-sa`, and is one of the desktop-only SA
//       analytics grids the docblock at the top excludes on purpose. It is not
//       this section's `manpower-deviation/`, which IS swept and listed.)
//
// `clients` has two, and one of them is a real hole:
//
//   /dashboard/admin/clients            — the directory listed below
//   🚨 /dashboard/admin/showcase  — `app/(showcase)/dashboard/admin/showcase/`,
//       a ROOT-level route group that exists precisely to escape the dashboard
//       layout: 45 unfixed controls across 13 files, gated on `clients` while
//       living outside `app/dashboard/admin/**`, which is also why #1025's
//       2,531-control census never counted it — that census was a folder walk.
//       It was the LAST uncovered admin surface, and the second entry in this
//       list whose breakpoint answer is not `md`. Swept in slice 8 and listed
//       below; see the comment on the `app/(showcase)` entry for the decision.
//
// `reports-admin` has EIGHT — the most of any key, and the reason the slice-6
// sweep covers two folders instead of one:
//
//   /dashboard/admin/reports            — the directory listed below
//   /dashboard/admin/clients/idof/augmentation — IDOF Hub A (2026-09):
//       relocated from /dashboard/admin/daily-reports (legacy-path-ok: historical note, route no longer exists). Swept for free as part
//       of the `clients` directory entry above (the augmentation queue and
//       detail pages live under app/dashboard/admin/clients/idof/, inside the
//       `clients` walk) — not a separate ADMIN_SECTION_DIRS entry.
//   /dashboard/admin/soundoff-duplicates — already covered, listed below
//   /dashboard/admin/reports-trash      — already covered, listed below
//   /dashboard/reports/securityassistant/uir/approved   — covered by
//   /dashboard/reports/securityassistant/uir/compliance — SA_PORTAL_FILES
//   /dashboard/reports/securityassistant/uir/stats      — covered by
//       UIR_STATS_FILES
//   🚨 /dashboard/reports/admin  — `app/dashboard/reports/admin/sa-payroll/`,
//       which was a real hole: 29 unfixed controls across 10 files, gated on
//       this key while living OUTSIDE `app/dashboard/admin/**`, which is also
//       why #1025's 2,531-control census never counted it — that census was a
//       folder walk. Unlike `/dashboard/admin/showcase` below, it is NOT a
//       separate breakpoint question: it nests under the same
//       `app/dashboard/layout.tsx` (`md:flex`, SidebarShell) as every admin
//       page, so the `md` argument that justifies directory coverage applies
//       to it unchanged — the SA portal next door is already swept at `md` for
//       the same reason. Swept in slice 6 and listed below.
//
// And `post-inspections` is a second key over a SUBSET of
// `/dashboard/admin/reports` (nested gate: viewing needs BOTH `reports-admin`
// from the parent layout and `post-inspections` from its own), so the directory
// walk covers it either way — the same shape as `manhour-dmc`.
//
//   🚨 `training` — TWO urlPrefixes, and the second one is `/kiosk`. That is
//       `app/(kiosk)/kiosk/`, a ROOT-level route group: 13 unfixed controls in
//       `KioskStation.tsx`, gated by `requireAdminSection('training')` in its
//       own layout, invisible to a folder walk of `app/dashboard/admin/**` and
//       invisible to a reader of this list before it was added. It is the
//       third hole this check has found, and the first one where the answer to
//       "does the `md` argument reach it?" is NO — see the comment on the
//       `app/(kiosk)` entry below for why it is swept at TAP_ALWAYS instead.
//       The shape to hunt is exactly this: a key whose prefix points OUTSIDE
//       the folder. The route groups are `(auth)`, `(kiosk)` and `(showcase)`;
//       `(kiosk)` and `(showcase)` are both swept and both listed below, and
//       `(auth)` serves no gated admin section. With those two in, every
//       urlPrefix of every key in `sections.ts` now resolves to a directory or
//       a file list named in this file — re-checked on the sixth run.
//
// So "the clients section" and "the clients directory" are different sets, and
// "the human-resources section" spans two folders — as does "the reports
// section", which is the one where checking cost 29 controls to find, and
// "the training section", which is the one where it cost 13. A reader
// auditing coverage by RBAC key must start from `sections.ts`; this list cannot
// tell them. SIX slices ran this check and THREE of them found a hole — it
// costs about two minutes and it has never once been a waste. The sixth run is
// the one that closes it out: nothing in `sections.ts` is uncovered any more,
// which is exactly why the next reader must keep running it when a key is
// ADDED, not assume the list is finished.
//
// 🚨 Three shapes recur across these sections and are where a plausible fix is
// silently wrong. All three are positive-controlled in `e2e/tap-targets/`:
//   - a native `<select>` takes `TAP_SELECT_MD` (`h-11`), never `TAP_MD`.
//     WebKit ignores `min-height` on a select AND discards its padding, so the
//     "fixed" control measures ~23px on an iPhone — smaller than the 36px it
//     started at — while Chromium reports 44px. The corollary bit here: a
//     shared file-local class const that dresses BOTH inputs and a select
//     (`SettingsForm`'s `inputCls` was exactly this) must be split, not have
//     the constant appended to it.
//   - an `<a>` is a non-replaced INLINE box, so `min-height` does not apply to
//     it at all — 18.84px measured. It needs `inline-flex items-center`. Where
//     the anchor's parent is already a flex/grid box the child is blockified
//     anyway and nothing more is needed; in flow content the display change is
//     NOT breakpointed and needs an `md:inline` revert, or desktop moves ~5px.
//     🚨 The blockified case is a limit of this check, not an exemption from
//     it: the regex reads THIS tag's class string and cannot see a parent, so a
//     genuine flex child still has to say `inline-flex items-center` out loud
//     (harmless — a flex item's own `display` is blockified either way). Three
//     of the four slice-2 agents hit this independently and all three were
//     right to add the class rather than argue with the guard.
//   - a `<th>`/`<td>` that takes the tap ITSELF takes `TAP_CELL_MD` (`h-11
//     md:h-auto`), never `TAP_MD` — a min-height does not reach a table-cell
//     any more than it reaches an inline box (29px before AND after, measured).
//     If the whole ROW is the target, `TAP_ROW_MD` on the `<tr>` floors every
//     cell through `[&>td]` and is the right one instead.
const ADMIN_SECTION_DIRS = [
  'app/dashboard/admin/activity',
  'app/dashboard/admin/anomalies',
  'app/dashboard/admin/audit-log',
  'app/dashboard/admin/clients',
  'app/dashboard/admin/cron-health',
  'app/dashboard/admin/deployment',
  'app/dashboard/admin/discipline-cases',
  'app/dashboard/admin/health',
  'app/dashboard/admin/human-resources',
  'app/dashboard/admin/manhour',
  'app/dashboard/admin/master-lists',
  'app/dashboard/admin/materials',
  'app/dashboard/admin/non-conforming-tags',
  'app/dashboard/admin/notifications',
  'app/dashboard/admin/ops',
  'app/dashboard/admin/owner-announcements',
  'app/dashboard/admin/reports',
  'app/dashboard/admin/reports-trash',
  // Not under `app/dashboard/admin/`, and listed here on purpose — see the
  // `reports-admin` passage in the docblock above. It is gated on the same RBAC
  // key as `admin/reports`, renders in the same `app/dashboard/layout.tsx`
  // shell, and therefore has the same `md` answer. This list is of admin
  // SECTIONS expressed as directories, not of directories under `admin/`.
  'app/dashboard/reports/admin/sa-payroll',
  'app/dashboard/admin/security',
  'app/dashboard/admin/settings',
  'app/dashboard/admin/soundoff-duplicates',
  'app/dashboard/admin/training',
  // The `training` key's SECOND urlPrefix, and the second entry in this list
  // that is not under `admin/`. It is here for the same reason
  // `reports/admin/sa-payroll` is — the list is of admin SECTIONS expressed as
  // directories — but it answers the breakpoint question DIFFERENTLY, and that
  // is the point worth reading:
  //
  //   `app/(kiosk)/kiosk/layout.tsx` is a bare `min-h-dvh` div under the ROOT
  //   layout. The kiosk does not nest under `app/dashboard/layout.tsx`, so the
  //   "every admin page renders in a shell that switches at `md`" argument
  //   that justifies directory coverage for everything above does NOT reach it.
  //   That is the same test `(showcase)` fails. The difference is that the
  //   kiosk's own answer is unambiguous once you look: it contains ZERO `md:`,
  //   `sm:`, `lg:` and `hidden` classes — no layout switch of any kind — and
  //   it is a shared station a guard drives with a thumb at every width. So it
  //   is swept with TAP_ALWAYS / TAP_ICON_ALWAYS, the family this guard's own
  //   failure message names for exactly this case ("If there isn't one, the
  //   page doesn't have one — use TAP_ALWAYS"), and NOT with the `md` family
  //   the rest of this list uses.
  //
  // 🚨 So do not "normalise" the kiosk to TAP_MD. A `md:min-h-0` in there would
  // hand a 44px control back to 36px on the very tablet the station runs on.
  'app/(kiosk)',
  // The `clients` key's THIRD urlPrefix, and the third entry in this list that
  // is not under `admin/` — `/dashboard/admin/showcase` is served from
  // `app/(showcase)/dashboard/admin/showcase/`. Like the kiosk above it, it
  // answers the breakpoint question DIFFERENTLY from every `admin/` entry, and
  // for a DIFFERENT reason, so read this before normalising it:
  //
  //   The showcase layout is a root-level route group whose only ancestor is
  //   `app/layout.tsx`. It does not nest under `app/dashboard/layout.tsx`
  //   (`md:flex`, SidebarShell), so the "every admin page renders in a shell
  //   that switches at `md`" argument that justifies directory coverage for
  //   everything above does not reach it — the same test `(kiosk)` fails.
  //
  //   But unlike the kiosk, this section is NOT free of breakpoints. Counted
  //   across all 20 `.tsx`: ZERO `md:`, ZERO `lg:`, five `sm:` (all density —
  //   StatChips' padding/type scale, the preview page's `sm:grid-cols-4`; none
  //   gates a control) and TEN `xl:`, which ARE a real switch. So the answer is
  //   not "no switch, therefore TAP_ALWAYS"; it is that the switch is at a
  //   breakpoint this file has no family for.
  //
  //   What the `xl` switch does (read the branches, not the wrapper class):
  //   ShowcaseApp.tsx:611 stacks the top chrome below `xl`, and the two
  //   `hidden xl:block` / `xl:hidden` pairs render the SAME component with the
  //   SAME props — TroublePanel / TyphoonPanel, once as a right rail and once in
  //   the bottom stack. It moves a panel; it does not change which controls
  //   exist. The file says so itself: "below xl the left block stacks ABOVE the
  //   control cluster … so every control stays reachable at phone/tablet
  //   widths; xl+ restores the original single-row wallboard layout."
  //
  //   ⇒ everything under 1280px is this page's own declared TOUCH layout.
  //   TAP_MD reverts at 768 and TAP_LG at 1024 — both fire INSIDE that range and
  //   would hand a 44px control back to ~24px on a 1024px tablet the page still
  //   treats as a phone. There is no TAP_XL family, and inventing one would buy
  //   a revert that ≥1280 does not want either: this is a full-screen
  //   `h-dvh overflow-hidden` MapLibre wallboard whose entire chrome is floating
  //   overlay pills that auto-fade, with no dense table or grid to inflate, and
  //   it is driven by a presenter's finger as often as by a mouse.
  //
  // 🚨 So it is swept with TAP_ALWAYS / TAP_ICON_ALWAYS / TAP_SELECT_ALWAYS, and
  // a `md:` anything in there is a bug, not a tidy-up. The one shape worth
  // knowing before editing it: `CHROME_CHIP_CLASS` (StatusFilter.tsx) dresses
  // nine elements across four files, and the three importing files repeat
  // TAP_ALWAYS at the call site ON PURPOSE — `localClassConsts` below resolves
  // class constants file-locally, so an imported one reads as bare here.
  'app/(showcase)',
  'app/dashboard/admin/users',
  'app/dashboard/admin/website-leads',
]

// The phone-first surfaces OUTSIDE the admin app — covered by DIRECTORY, for
// the same reason ADMIN_SECTION_DIRS is: once the breakpoint question has one
// answer for a whole surface, a file list buys nothing and costs the thing that
// matters, which is that a NEW file lands covered on the day it is written.
//
// Where this list came from, because the provenance is the argument for it:
// `app/dashboard/documents/MyDocumentsList.tsx` was reported as an uncovered
// phone-first file (its own header comment says "Phone-first stacked cards"),
// and the obvious fix was to name that one file. Naming it would have been
// wrong. A coverage probe — every `.tsx` under `app/` and `components/` that no
// group above names, added to COVERED_FILES temporarily and run — found 745
// uncovered files, of which 311 carried at least one sub-44px control, 1092
// controls in all. MyDocumentsList was 5 of those 1092. A one-file group would
// have closed 0.5% of the hole and made the list look finished.
//
// So the directories below are the PHONE-FIRST part of that result: the guard
// LMS a guard takes on a phone, the supervisor's field portal, the public and
// auth screens every user meets before the shell exists, the offline fallbacks,
// and the home/quick-file surfaces. The directories below hold 192 `.tsx` and
// the root file makes 193, of which 3 were already covered by an earlier group
// — so 190 files are new here, coverage 1107 -> 1297. 75 of them needed a fix,
// and 272 controls were short. Every file in every directory here was opened by
// that probe — the clean ones are clean by MEASUREMENT, not by assumption,
// which is what makes a directory entry honest rather than a promise.
//
// 🚨 The breakpoint answer here is TAP_ALWAYS, and it is NOT the `md` the admin
// sections use. Read this before "normalising" one of these files to TAP_MD:
//
//   The `md` argument for ADMIN_SECTION_DIRS is that those pages render in the
//   admin shell (drawer -> static sidebar at `md`) AND are dense desktop grids
//   above it, where a 4px-taller row is a visible regression. The second half
//   is what buys the revert, and it is false for every directory below. These
//   are single-column phone-first forms and card lists — a guard filing from a
//   post, a supervisor encoding a DAR in the field, an applicant checking a
//   status on their own phone. There is no dense desktop variant to protect, so
//   a revert at `md` would hand a 44px control back to ~30px for no gain. This
//   is the case `lib/ui/tap-target.ts` names outright: "If you can't find one,
//   the page doesn't have one — use TAP_ALWAYS."
//
//   Measured, not assumed: of the 75 files swept, exactly TWO contain a
//   `hidden`-plus-breakpoint pair at all, and only ONE of them gates a control.
//
//     - `supervisors-portal/expiring-files/ExpiringFilesView.tsx` — a real
//       `hidden md:block` table paired with an `md:hidden` card list, so it is
//       on the `_MD` family for its OWN layout, and the reason is in place.
//     - `supervisors-portal/manhour-audits/AuditsClient.tsx` LOOKS like the
//       same shape and is not: its four `hidden sm:` / `sm:hidden` classes sit
//       on a <span>, a <p> and a <Separator> — progressive disclosure of TEXT
//       and badges, not a layout switch. All ten of its controls render at
//       every width, so it is TAP_ALWAYS. This is the #1004 / #1009 shape in
//       miniature: the breakpoint is real, and it is not on the control.
//
// 🚨 THREE files here are on the `_MD` family, and only the first is about its
// own layout. The other two are the SHARED COMPONENTS rule in
// `lib/ui/tap-target.ts` biting inside a phone-first directory, which is the
// thing a directory entry cannot express on its own:
//
//   - `components/dar/AreaGroups.tsx` is rendered by the phone DAR cards AND by
//     the admin By-Post matrix (`admin/manhour/dar/…/MatrixLayout.tsx`), where
//     it wraps a dense post TABLE. Its own phone consumer `DARMobileCards` is
//     already `_MD`, so `_ALWAYS` here would have been inconsistent with its
//     sibling AND grown every area header in an admin grid.
//   - `components/training/CertificateLink.tsx` renders in the ACTIONS COLUMN
//     of two admin queue tables (`training/dashboard`, `training/refreshers`).
//     At `_ALWAYS` it puts a 44px floor on every row of both.
//
// 🔑 So "this directory is phone-first" is a statement about the DIRECTORY, not
// about every file in it. Before sizing a `components/**` file here, grep its
// call sites: one that also renders in a dense admin grid takes `_MD`, per
// SHARED COMPONENTS. The modals and banners in these directories were checked
// the same way and correctly stayed `_ALWAYS` — they open as centered dialogs
// or page-header CTAs, with no grid geometry to protect.
//
// 🚨 `app/(auth)` and `app/client-portal` do not nest under
// `app/dashboard/layout.tsx` at all — no shell, no sidebar, no `md` switch to
// inherit even in principle. `app/global-error.tsx` replaces the ROOT layout,
// so it has no shell by construction; it is listed as a file below because a
// directory entry for `app/` would pull in the entire tree.
const PHONE_SURFACE_DIRS = [
  // Public + auth: the screens a user meets before any shell exists.
  'app/(auth)',
  'app/applicant-status',
  // The applicant's page (a QR poster, their own phone) and the HR room screen beside it.
  'app/apply',
  'app/auth',
  'app/client-portal',
  // The offline fallback route and its shared components. A user is on a phone
  // with no signal by definition; there is no desktop story to protect.
  'app/offline',
  'components/offline',
  // The guard LMS — lessons and exams taken on a phone.
  'app/dashboard/training',
  'components/training',
  // The supervisor's field portal, and the components it renders through.
  'app/dashboard/supervisors-portal',
  'components/supervisors-portal',
  // Field-filing surfaces and the two role home screens.
  'components/quick-file',
  'components/arrival-soundoff',
  'components/dar',
  'components/guard-home',
  'components/sa-home',
  // The three personal dashboard surfaces every role reaches from a phone.
  'app/dashboard/documents',
  'app/dashboard/settings',
  'app/dashboard/notifications',
]

// The dashboard CARD KIT — `components/dashboard/**`, the folder the
// `card-surface` group above deliberately declined to imply coverage of.
//
// It is its own group rather than an `ADMIN_SECTION_DIRS` entry or a
// `PHONE_SURFACE_DIRS` entry because it is honestly neither, and the summary
// line should say so. What it actually is, measured by resolving every file's
// consumers transitively up to the route files:
//
//   - **37 of the 40 files that held a short control are ADMIN-ONLY** — the
//     admin dashboard's own cards, pills, launchpad, activity rail and the
//     shared `AnomalyListPage` behind 44 anomaly drill-downs. Those render in
//     `app/dashboard/layout.tsx`, whose switch is `md`, so they take the same
//     `md` answer every `ADMIN_SECTION_DIRS` entry does.
//   - **THREE are genuinely shared** with the phone-first role homes:
//     `CardShell.tsx`, `CardItemList.tsx` and `CardErrorFallback.tsx` render
//     inside `components/guard-home`, `components/sa-home` and
//     `components/supervisors-portal` as well as the admin dashboard. Those
//     three are the SHARED COMPONENTS rule in `lib/ui/tap-target.ts`: a
//     component with no single page to read defaults to `_MD`. Reverting at
//     `md` is slightly conservative on a role home that has no switch of its
//     own, and that trade is the one the docblock already argues for.
//
// 🔑 So the discriminator for a NEW file here is the same one
// `PHONE_SURFACE_DIRS` states in reverse: grep its call sites. A card that only
// the admin dashboard renders is `_MD` because the admin shell is `md`; one the
// role homes render too is `_MD` because SHARED COMPONENTS says so. Both roads
// arrive at `_MD`, which is why this directory has a single answer at all — do
// not read that as "components/** is always _MD".
//
// One file answers differently and says why in place: `QuickCreateFab.tsx` is
// wrapped `md:hidden`, so it exists ONLY below `md` and a constant that reverts
// AT `md` would revert nowhere it renders — `TAP_ALWAYS`, the same call #1092
// made for the below-`md` import notice.
const DASHBOARD_SURFACE_DIRS = ['components/dashboard']

// The admin COMPONENT kit — `components/admin/**`, the folder every admin
// section renders its shared pieces through. The last of the three
// `components/` trees the Tier C audit measured, and the companion to
// `DASHBOARD_SURFACE_DIRS` above: same shape of question, and — measured, not
// assumed — the same answer.
//
// What it is, resolving every offender file's consumers TRANSITIVELY up to the
// route files rather than one import level:
//
//   - **25 of the 33 files that held a short control are ADMIN-ONLY** — the
//     deployment-statistics tabs, the employee-profile header and its timeline,
//     the Manhour crosscheck panels, the movements drill-downs. Those render in
//     `app/dashboard/layout.tsx`, whose switch is `md`, so they take the same
//     `md` answer every `ADMIN_SECTION_DIRS` entry does.
//   - **EIGHT are shared outside admin**: `bulk/BulkBar.tsx` (13 routes, all
//     non-admin) and `bulk/ReassignDialog.tsx` (9) render in the guard and SA
//     portals; `CardColumnsControl.tsx`, `TapToRefreshBanner.tsx` and the four
//     `manhour/Crosscheck*` panels also render under
//     `app/dashboard/reports/**` and `app/dashboard/supervisors-portal/**`.
//     Two independent arguments put those at `_MD` as well: #1035's layout-chain
//     discriminator (every one of those routes nests under the SAME
//     `app/dashboard/layout.tsx`, `md:flex` SidebarShell — the thing that makes
//     `sa-payroll` a different case from `(showcase)`), and the SHARED
//     COMPONENTS rule in `lib/ui/tap-target.ts`, which says a component with no
//     single page to read defaults to the `_MD` variant.
//
// 🔑 So both roads arrive at `_MD` again, and — as the note on
// `DASHBOARD_SURFACE_DIRS` says — do NOT read that as "`components/**` is
// always `_MD`". It is two arguments that happen to agree, checked per file.
//
// The measured shape of the slice, worth keeping because each of these is a
// zero that a previous slice shipped WRONG and so was checked rather than
// assumed: **zero layout switches** in the 33 files (every `sm:`/`md:`/`lg:` is
// density or a grid-column widening, and a chart-panel widening is not a
// switch); **zero `<select>`**; **zero `min-h-*`/`min-w-*`**, so no constant
// here needed #1036's `md:min-h-[Npx]` re-pin; **five `<table>`s, none with a
// paired `md:hidden` card list and none inside a `hidden md:*` wrapper**, so a
// phone renders all five and no marker in this slice may claim a phone cannot
// reach a control; and exactly ONE cell/row tap target
// (`movements/DeploymentReportView.tsx`'s `<tr role="button">` → `TAP_ROW_MD`).
//
// One file answers differently and says so in place: `CardColumnsControl.tsx`'s
// OWN root is `hidden md:inline-flex` — not a caller's wrapper, and all 22 call
// sites were checked to confirm none overrides it through the `className` prop
// it appends — so it does not exist below `md` at all and a constant reverting
// AT `md` would revert everywhere it renders. It carries an opt-out marker
// instead, and it is the only file in this tree where that reason is true.
const ADMIN_COMPONENT_DIRS = ['components/admin', 'components/post-proposals']

// The REPORTS component kit — `components/reports/**`, the folder the guard
// and SA report surfaces render through. The last of the three `components/`
// trees the Tier C audit measured, and the hardest of them, because the folder
// mixes two kinds of screen that look nothing alike: phone-first filing forms
// (the pickers, the photo input, the classification selects) and the wide
// reconciliation grids of the SA analytics pages (the DMC pivot, the manhour
// deviation view, the non-compliance tables).
//
// The breakpoint question still has ONE answer. Every offender file's
// consumers were resolved TRANSITIVELY to route files, and all of them are
// under `app/dashboard/**` — so #1035's LAYOUT-CHAIN discriminator applies
// verbatim (they all nest under `app/dashboard/layout.tsx`, `md:flex`
// SidebarShell), and the SHARED COMPONENTS rule in `lib/ui/tap-target.ts`
// agrees for the ones with more than one consumer. `_MD` throughout. As with
// `DASHBOARD_SURFACE_DIRS` and `ADMIN_COMPONENT_DIRS`, that is two arguments
// happening to agree — NOT a rule that `components/**` is `_MD`.
//
// 🚨 The one thing worth knowing before adding to this list: the "deliberately
// NOT swept" note at the top of this file names the SA analytics PAGES
// (`*/dtr`, `*/manhour-deviation`, `*/noncompliance`, `*/dashboard (store analytics)`) as
// desktop-only surfaces. That is an argument about those pages' own files,
// which carry a dense desktop table AND a phone card list in one file and so
// cannot be judged per-file. It is NOT an argument about the components they
// render, and it is not a claim that a phone never sees them: measured over
// all 50 `.tsx` here, there are **ZERO layout switches** — every `md:hidden` /
// `hidden md:*` in the folder is a column-density switch inside
// `NonComplianceDashboard`, and all TEN `<table>`s are `overflow-x-auto`
// scrollers a phone renders and scrolls. So `desktop-only` is false in this
// folder and no marker in it may claim it; the DENSITY trade-off is the
// legitimate reason, and it is argued in place where it is taken.
//
// The pivot is where that mattered. `dmc/DtrPivotTable.tsx` is the one file
// with cell-level tap targets, and #1027's line ("in the column grid ⇒ exempt;
// spanning the whole table ⇒ sized") was DECIDED against exempting them, by
// measurement rather than by precedent: the table sizes its date columns at
// 46px, so a 44px cell TILES inside its own column instead of overlapping the
// neighbours that made #1004 exempt an 18px calendar grid, and the table's
// scrollWidth is unchanged. Harness: `e2e/tap-targets/reports-slice-probe.mjs`.
//
// 🏁 And the question the `admin` slice deferred is CLOSED here: there is no
// `TAP_CELL_LG` / `TAP_ROW_LG`, and there should not be. This slice holds the
// program's only five cell/row tap targets, and not one of them sits at an
// `lg` switch — the folder's only `lg:` classes are `lg:grid-cols-N` widenings
// and one `hidden lg:table-cell` column. Both variants would still ship
// unexercised, so neither was added.
const REPORTS_COMPONENT_DIRS = ['components/reports']

// The GUARD-MOVEMENT component kit — `components/movements/**`, the filing,
// review and records surface for every guard movement, and the companion
// `components/guard-requests/**` below it. These two are the LAST of the
// `components/` trees the tap-target program measured: they were never part of
// the 422 controls "Tier C" scoped (`components/{dashboard,admin,reports}`) and
// so came into this guard still unopened, at 54 controls / 13 files and
// 43 / 13 respectively.
//
// The breakpoint answer is `md`, and unusually for this program it is settled
// by a HOOK rather than a class:
//
//   - `records/RecordsTable.tsx` (and `guard-requests/records/RequestsRecordsTable
//     .tsx`) choose cards-vs-table through `lib/use-table-view.ts`, whose
//     viewport default is `matchMedia('(max-width: 767px)') => 'cards'`. 767px
//     IS the `md` boundary, so the folder's real layout switch is `md`; it
//     simply is not spelled as a class. Measured over both folders there are
//     ZERO `hidden md:*` / `md:hidden` pairs — every `sm:`/`md:`/`lg:` class
//     present is density (`md:text-sm`, `sm:py-1`), a grid-column widening or a
//     `max-w`, and a widening is not a switch.
//   - Independently, every offender file's consumers resolve TRANSITIVELY to
//     route files under `app/dashboard/**` — the guard-movement section, the
//     supervisors' portal Movements & Requests page, the employee profile and
//     the notifications page — all of which nest under `app/dashboard/layout.tsx`
//     (`md:flex` SidebarShell). That is #1035's LAYOUT-CHAIN discriminator, and
//     it says `md` too.
//
// 🔑 Two arguments arriving at the same answer, checked per file — NOT a rule
// that `components/**` is `_MD`, exactly as the three notes above say.
//
// 🚨 The fact that made every marker in these two folders checkable: the three
// `<table>`s here are NOT desktop-only. `useTableView` seeds `'table'` for SSR
// parity and falls back to cards on <=767px **only when no preference is
// SAVED**, so a viewer who once chose Table keeps the table on a phone forever
// (#1009's shape, and the thing #1116 found shipped false twice). No marker in
// either folder may excuse a control by claiming a phone cannot reach it, and
// none does.
//
// The rest of the measured shape, each item a zero a previous slice shipped
// WRONG and so checked rather than assumed: exactly TWO cell/row tap targets,
// both `<tr onClick>` row-expanders (`records/RecordsTable.tsx` and
// `guard-requests/records/RequestsRecordsTable.tsx`) => `TAP_ROW_MD`, and still
// no `lg` switch anywhere, so #1112's decision not to add `TAP_CELL_LG` /
// `TAP_ROW_LG` stands; SIX `<select>`; THREE full-screen backdrops; TWO native
// checkboxes, both already inside a text-bearing `<label>`.
const MOVEMENTS_COMPONENT_DIRS = ['components/movements']

// The GUARD-REQUESTS component kit — the supervisor-initiated VL / swap-DO /
// consecutive-DO / transfer request forms, their shared co-guard modal, and the
// records list. Same argument as `MOVEMENTS_COMPONENT_DIRS` above, which see;
// they ship together because they render side by side on
// `app/dashboard/supervisors-portal/movements-requests`.
//
// 🚨 The one thing that is different here, and the reason this folder is a
// separate entry rather than a second path in the list above: ELEVEN of its
// controls were already sized BY HAND before this guard ever opened the folder,
// ten of them as the literal string `min-h-[44px] sm:min-h-0` — i.e. `TAP_SM`
// without its `touch-manipulation`, reverting at 640px. `HAS_LITERAL_44`
// accepts those, so they are not offenders, and they are left alone here rather
// than converted: see the note at their call sites. It is worth knowing they
// exist before reading this folder's constants as inconsistent.
const GUARD_REQUEST_COMPONENT_DIRS = ['components/guard-requests']

// The root error boundary. It replaces `app/layout.tsx` itself when it renders,
// so it is in no section and under no shell — and it is the one screen whose
// only control ("Try again") is the user's sole way out.
const PHONE_ROOT_FILES = ['app/global-error.tsx']

// The admin root — the six files that sit directly in `app/dashboard/admin/`
// rather than in a section. Listed individually because the directory itself
// cannot be: recursing it would pull in the six big sections above.
const ADMIN_ROOT_FILES = [
  'app/dashboard/admin/AdminDashboard.tsx',
  'app/dashboard/admin/EmailPausedBanner.tsx',
  'app/dashboard/admin/error.tsx',
  'app/dashboard/admin/layout.tsx',
  'app/dashboard/admin/loading.tsx',
  'app/dashboard/admin/page.tsx',
]

// The UIR Statistics tab — the new "Statistics" screen under
// `securityassistant/uir/`, and the components it renders through. A
// filter bar, KPI tiles, chart cards and a View-all detail panel that an SA
// or admin reads on a phone, so it is exactly the surface this guard exists
// for. `StatsFilterBar` is the one file with its own layout switch (`hidden
// md:block` desktop filter row paired with `md:hidden` mobile Sheet), and it
// is `md` — the same breakpoint the rest of this feature and the surrounding
// admin/SA shell already use, so `TAP_MD` throughout is correct for every
// file below, not just that one. `__tests__/` is excluded: it renders no
// production JSX for a thumb to land on. `charts/` is a sub-directory the
// allowlist would otherwise never see — its `.impl.tsx` files render no
// `<button>` today, but are listed so a future clickable element there gets
// measured.
const UIR_STATS_FILES = [
  'components/stats/filter-primitives.tsx',
  'components/uir-stats/AreaCityCard.tsx',
  'components/uir-stats/BacklogAgeCard.tsx',
  'components/uir-stats/BarList.tsx',
  'components/uir-stats/CalendarHeatmap.tsx',
  'components/stats/ChartCard.tsx',
  'components/uir-stats/CompareTable.tsx',
  'components/uir-stats/ControllableCard.tsx',
  'components/uir-stats/DailyTrendCard.tsx',
  'components/uir-stats/DataQualityList.tsx',
  'components/uir-stats/DetailPanel.tsx',
  'components/uir-stats/DowCard.tsx',
  'components/uir-stats/EvidenceBySite.tsx',
  'components/uir-stats/FilterChips.tsx',
  'components/uir-stats/GuardTable.tsx',
  'components/uir-stats/HeatmapGrid.tsx',
  'components/uir-stats/KpiTile.tsx',
  'components/uir-stats/NotableChanges.tsx',
  'components/uir-stats/ParetoCard.tsx',
  'components/uir-stats/PendingOverTimeCard.tsx',
  'components/uir-stats/PeriodChart.tsx',
  'components/uir-stats/QuadrantCard.tsx',
  'components/uir-stats/QualityGauges.tsx',
  'components/uir-stats/RegionPcCard.tsx',
  'components/uir-stats/RejectionReasonsCard.tsx',
  'components/uir-stats/RepeatIssuesTable.tsx',
  'components/uir-stats/RiskByPeriod.tsx',
  'components/uir-stats/RiskDonutCard.tsx',
  'components/uir-stats/SaTable.tsx',
  'components/uir-stats/Section.tsx',
  'components/stats/SegmentedScroller.tsx',
  'components/uir-stats/SiteTable.tsx',
  'components/uir-stats/StatsFilterBar.tsx',
  'components/uir-stats/StatusStack.tsx',
  'components/uir-stats/SummaryCard.tsx',
  'components/uir-stats/TargetsCard.tsx',
  'components/uir-stats/TurnaroundHistogram.tsx',
  'components/uir-stats/TypeMatrix.tsx',
  'components/uir-stats/WaterfallCard.tsx',
  'components/uir-stats/charts/DailyTrend.impl.tsx',
  'components/uir-stats/charts/DailyTrend.tsx',
  'components/uir-stats/charts/Pareto.impl.tsx',
  'components/uir-stats/charts/Pareto.tsx',
  'components/uir-stats/charts/PendingLine.impl.tsx',
  'components/uir-stats/charts/PendingLine.tsx',
  'components/uir-stats/charts/Quadrant.impl.tsx',
  'components/uir-stats/charts/Quadrant.tsx',
  'components/uir-stats/charts/RiskDonut.impl.tsx',
  'components/uir-stats/charts/RiskDonut.tsx',
  'components/uir-stats/charts/TreemapChart.impl.tsx',
  'components/uir-stats/charts/TreemapChart.tsx',
  'components/uir-stats/charts/Waterfall.impl.tsx',
  'components/uir-stats/charts/Waterfall.tsx',
  'app/dashboard/reports/securityassistant/uir/stats/UirStatsDashboard.tsx',
  'app/dashboard/reports/securityassistant/uir/stats/loading.tsx',
  'app/dashboard/reports/securityassistant/uir/stats/page.tsx',
]

// Critical Incident Statistics (ci-stats PR2). Same `md` switch as UIR_STATS_FILES
// above — the filter bar's `hidden md:block` desktop row paired with a `md:hidden`
// Sheet trigger, and the board's `hidden md:block` table paired with a `md:hidden`
// MobileCard list. Task 9 (filter bar + chips) and Task 10 (Right-now board) land
// here first; later units append their own files rather than opening a new group —
// see the plan's Task 18 (`docs/superpowers/plans/2026-09-04-ci-stats.md`).
const CI_STATS_FILES = [
  'app/dashboard/reports/securityassistant/critical-incident/stats/CiStatsDashboard.tsx',
  'components/ci-stats/AgeBuckets.tsx',
  'components/ci-stats/ByResolverTable.tsx',
  'components/ci-stats/BySaTable.tsx',
  'components/ci-stats/CalibrationCard.tsx',
  'components/ci-stats/CaseBoard.tsx',
  'components/ci-stats/CctvByPeriod.tsx',
  'components/ci-stats/CctvByType.tsx',
  'components/ci-stats/CctvFunnel.tsx',
  'components/ci-stats/CctvOutstanding.tsx',
  'components/ci-stats/CiDetailPanel.tsx',
  'components/ci-stats/CiFilterChips.tsx',
  'components/ci-stats/CiPeriodChart.tsx',
  'components/ci-stats/CiStatsFilterBar.tsx',
  'components/ci-stats/CritChip.tsx',
  'components/ci-stats/DataQualityList.tsx',
  'components/ci-stats/DeliveryStatus.tsx',
  'components/ci-stats/DigestCard.tsx',
  'components/ci-stats/EffortCard.tsx',
  'components/ci-stats/EvidenceBySite.tsx',
  'components/ci-stats/ExportsCard.tsx',
  'components/ci-stats/FilingLagHistogram.tsx',
  'components/ci-stats/FlowChart.tsx',
  'components/ci-stats/GuardCtrlByType.tsx',
  'components/ci-stats/LagCard.tsx',
  'components/ci-stats/OwnerWorkload.tsx',
  'components/ci-stats/Quadrant.tsx',
  'components/ci-stats/RatingHistogram.tsx',
  'components/ci-stats/ReportContents.tsx',
  'components/ci-stats/ResolutionByBand.tsx',
  'components/ci-stats/RiskSwatch.ts',
  'components/ci-stats/SitesCard.tsx',
  'components/ci-stats/StagePill.tsx',
  'components/ci-stats/TargetsCard.tsx',
  'components/ci-stats/TtrHistogram.tsx',
  'components/ci-stats/TypesPareto.tsx',
  'components/stats/AreaCityBars.tsx',
  'components/stats/BulletChart.tsx',
  'components/stats/CalendarHeatmap.tsx',
  'components/stats/DowBars.tsx',
  'components/stats/HeatmapGrid.tsx',
  'components/stats/QualityGauges.tsx',
  'components/stats/RegionPcBars.tsx',
  'components/stats/RepeatSitesTable.tsx',
]

// Every `.tsx` under a covered section. Sorted so the offender list reads in a
// stable order, and de-duplicated against the file allowlists below — five of
// these files are already named in ADMIN_CALLSITE_FILES.
function tsxUnder(dir, listName = 'ADMIN_SECTION_DIRS') {
  const out = []
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = `${d}/${e.name}`
      if (e.isDirectory()) walk(full)
      // Co-located tests are not a surface a thumb lands on. A `.test.tsx` in an
      // admin section dir is swept in by the DIRECTORY listing below, and its
      // component mocks are usually a bare `<button>` standing in for a real
      // control — sizing those to 44px measures nothing. Every other guard in
      // scripts/ excludes tests from its scan set the same way; this one is
      // listed by directory rather than by file, so it needed saying explicitly.
      else if (e.name.endsWith('.tsx') && !/\.(test|spec)\.tsx$/.test(e.name)) out.push(full)
    }
  }
  // 🚨 A directory that is not there is an ERROR, not an empty list. Every file
  // allowlist above is protected by the `missing` check further down — rename a
  // listed file and the guard says so. A directory had no such protection: the
  // first spelling of this walk was `if (existsSync(dir)) walk(dir)`, so
  // renaming or typo'ing one entry silently dropped every file under it, the
  // run stayed GREEN, and the only trace was a smaller number in a summary line
  // nobody diffs. Found by a positive control, which is the only way this guard
  // has ever found anything: `deployment` -> a path that does not exist took
  // coverage from 599 files back to 421 without a word.
  if (!existsSync(dir)) {
    console.error(
      `✖ ${listName} names a directory that does not exist:\n\n  ${dir}\n\n` +
        'A renamed or deleted section silently drops every file under it from\n' +
        'this guard — the run stays green and coverage just shrinks. Update the\n' +
        'list in scripts/check-shell-tap-targets.mjs, or remove the entry on\n' +
        'purpose if the section really is gone.',
    )
    process.exit(1)
  }
  walk(dir)
  // 🚨 …and the half of that trap `existsSync` does not catch: a directory that
  // IS there and holds no `.tsx` at all. Point an entry one level too deep, or
  // at a directory of `.ts` actions, and it contributes ZERO files while every
  // check stays green — the same silently-empty set, one step further along.
  if (out.length === 0) {
    console.error(
      `✖ ${listName} names a directory with no .tsx under it:\n\n  ${dir}\n\n` +
        'An entry that matches nothing is indistinguishable from one that was\n' +
        'never added — the run stays green and the section is simply unchecked.\n' +
        'Point it at the section root, or remove the entry.',
    )
    process.exit(1)
  }
  return out
}
const ADMIN_SECTION_FILES = ADMIN_SECTION_DIRS.flatMap((d) => tsxUnder(d, 'ADMIN_SECTION_DIRS')).sort()
const PHONE_SURFACE_FILES = PHONE_SURFACE_DIRS.flatMap((d) => tsxUnder(d, 'PHONE_SURFACE_DIRS')).sort()
const DASHBOARD_SURFACE_FILES = DASHBOARD_SURFACE_DIRS.flatMap((d) =>
  tsxUnder(d, 'DASHBOARD_SURFACE_DIRS'),
).sort()
const ADMIN_COMPONENT_FILES = ADMIN_COMPONENT_DIRS.flatMap((d) =>
  tsxUnder(d, 'ADMIN_COMPONENT_DIRS'),
).sort()
const REPORTS_COMPONENT_FILES = REPORTS_COMPONENT_DIRS.flatMap((d) =>
  tsxUnder(d, 'REPORTS_COMPONENT_DIRS'),
).sort()
const MOVEMENTS_COMPONENT_FILES = MOVEMENTS_COMPONENT_DIRS.flatMap((d) =>
  tsxUnder(d, 'MOVEMENTS_COMPONENT_DIRS'),
).sort()
const GUARD_REQUEST_COMPONENT_FILES = GUARD_REQUEST_COMPONENT_DIRS.flatMap((d) =>
  tsxUnder(d, 'GUARD_REQUEST_COMPONENT_DIRS'),
).sort()

const COVERED_FILES = [
  ...SHELL_FILES,
  ...GUARD_PORTAL_FILES,
  ...SA_PORTAL_FILES,
  ...SHARED_PICKER_FILES,
  ...QUEUE_SHELL_FILES,
  ...EXPERIENCE_FILES,
  ...PRIMITIVE_FILES,
  ...CARD_FILES,
  ...AWOL_REVIEW_FILES,
  ...ADMIN_CALLSITE_FILES,
  ...ADMIN_ROOT_FILES,
  ...UIR_STATS_FILES,
  ...PHONE_ROOT_FILES,
  ...CI_STATS_FILES,
  // Directory-derived, so they can overlap the lists above; dedupe rather than
  // report one element twice.
  ...ADMIN_SECTION_FILES,
  ...PHONE_SURFACE_FILES,
  ...DASHBOARD_SURFACE_FILES,
  ...ADMIN_COMPONENT_FILES,
  ...REPORTS_COMPONENT_FILES,
  ...MOVEMENTS_COMPONENT_FILES,
  ...GUARD_REQUEST_COMPONENT_FILES,
]

// 🚨 The coverage ratchet — the one positive control this guard could not run
// on itself. Every OTHER integrity check here answers "is this entry wrong?"
// (a file that no longer exists, a directory that is not there, a group missing
// from the summary). None of them answers "did coverage just SHRINK?", and a
// shrink is what every one of those bugs actually produced: a smaller number in
// a summary line nobody diffs, under a cheerful ✔. Delete a group from
// COVERED_FILES, drop a directory from ADMIN_SECTION_DIRS, or let a refactor
// move a whole section out from under a listed path, and the guard reports
// success over a corpus it no longer reads.
//
// So the total is asserted, not merely printed. It only ever fails on a DROP —
// the app grows and `ADMIN_SECTION_FILES` grows with it, which needs no action.
// Lowering this number is a deliberate act with a reason in the commit message.
// 1596 -> 1578 (2026-09-16): the ADMIN_SECTION_DIRS walk above now skips
// `.test.tsx` / `.spec.tsx`. Those 18 co-located test files were being swept in
// by the directory listing and were never a surface a thumb lands on — the
// trigger was a `<button>` inside a `vi.mock` component stub. No real control
// stopped being checked; the positive control below was re-run against a
// non-test file in an admin section dir to prove coverage survived the change.
const COVERAGE_FLOOR = 1578
const coveredNow = new Set(COVERED_FILES).size
if (coveredNow < COVERAGE_FLOOR) {
  console.error(
    `✖ Tap-target coverage SHRANK: ${coveredNow} files, was at least ${COVERAGE_FLOOR}.\n\n` +
      'Something stopped being checked. Usual causes, in order of likelihood:\n' +
      '  - a section directory was renamed or moved, so ADMIN_SECTION_DIRS now\n' +
      '    walks a path with fewer files under it;\n' +
      '  - an allowlist group was edited down;\n' +
      '  - files really were deleted.\n\n' +
      'Only the last one is fine. If it is, lower COVERAGE_FLOOR in\n' +
      'scripts/check-shell-tap-targets.mjs to ' + coveredNow + ' and say why in the\n' +
      'commit message — that edit is the record that a human looked.',
  )
  process.exit(1)
}

// `Button` (the shared `components/ui/button.tsx` primitive) is in here
// deliberately: its size variants are h-8 / h-9 / h-10 / size-9 and NONE of
// them reach 44px, so an unadorned `<Button>` on a phone-first page is a 36px
// target. `min-height` beats `height` in CSS and tailwind-merge keeps both, so
// the fix is `className={TAP_ALWAYS}` at the call site.// The matchers and the pure text helpers live in their own module so the unit
// test can reach them — every bug this guard has shipped was silent (a matcher
// that matched nothing, a stripper that ate live code), which reads as a clean
// run. See scripts/lib/tap-target-matchers.mjs and scripts/__tests__/.
import {
  INTERACTIVE,
  HAS_TAP,
  OPT_OUT_LOOKBACK,
  reasonedMarkerLines,
  FIELD,
  HAS_HEIGHT_44,
  HAS_SELECT_TAP,
  HAS_TEXTAREA_TAP,
  CELL_HEIGHT_TAP,
  ROW_HEIGHT_TAP,
  IS_HIDDEN,
  IS_VISUALLY_HIDDEN,
  IS_DISPLAY_NONE,
  DOM_TAG,
  ALREADY_TAG_MATCHED,
  INTERACTIVE_COMPONENT,
  RADIX_TRIGGER,
  RADIX_DISMISS,
  HAS_AS_CHILD,
  PRIMITIVE_CONTROL,
  isTapTarget,
  localClassConsts,
  expandTag,
  lopsidedTernary,
  stripComments,
  assertStripSane,
  readOpeningTag,
  MIN_HEIGHT_TAP,
  INLINE_INEFFECTIVE_SIZE,
  SELECT_HEIGHT_TAP,
  HAS_BOX,
  TAP_IDENT,
  QUEUE_VIEW_FLAG,
  QUEUE_COLUMN_DECL,
  IMPORT_FROM,
  PHONE_REACHABILITY_CLAIM,
  tapOkMarkers,
  resolveImportSpec,
} from './lib/tap-target-matchers.mjs'


const offenders = []
const missing = []
// Not offenders and not errors: class constants whose ternary branches disagree
// about carrying a tap constant. `localClassConsts` answers the UNION, so these
// PASS — this list is the record of what that union let through. See
// `lopsidedTernary` in the matcher module for why it is a warning, not a red.
const lopsided = []
const lopsidedSeen = new Set()
// The wrong-CONSTANT pass. Kept separate from `offenders` because it is a
// different failure: not "nobody sized this", but "somebody sized it and it
// still does not work on the device that matters". See the block above
// MIN_HEIGHT_TAP in scripts/lib/tap-target-matchers.mjs for why each exists.
const wrong = []
const TAP_EXPORTS = new Set(
  [...readFileSync('lib/ui/tap-target.ts', 'utf8').matchAll(/export const (\w+)/g)].map(
    (m) => m[1],
  ),
)

for (const file of new Set(COVERED_FILES)) {
  if (!existsSync(file)) { missing.push(file); continue }
  const raw = readFileSync(file, 'utf8')
  const strip = {}
  const src = stripComments(raw, strip)
  assertStripSane(file, raw, src, strip)
  const rawLines = raw.split('\n')
  const constNotes = {}
  const consts = localClassConsts(src, constNotes)
  // Line numbers carrying a real, reasoned opt-out. Computed once per file.
  const markerLines = reasonedMarkerLines(raw, src, strip.spans ?? [])

  for (const [regex, kind] of [
    [INTERACTIVE, 'control'],
    [FIELD, 'field'],
    // Blind spot 1: a pointer handler (or an interactive ARIA role) on a tag
    // that is not itself a control. `DOM_TAG` matches every lowercase tag, so
    // the handler/role test in `isTapTarget` is what does all the work.
    [DOM_TAG, 'handler'],
    // Blind spot 2: a control that is a component, matched by name.
    [INTERACTIVE_COMPONENT, 'component'],
    [PRIMITIVE_CONTROL, 'component'],
    // Blind spot 3: a Radix trigger with no `asChild`, which makes Radix
    // render its own bare <button> — a control with no tag at the call site
    // and no primitive file to fix it in. See RADIX_TRIGGER.
    [RADIX_TRIGGER, 'trigger'],
    // Same rule, the dismiss half of it, and the half that is actually load-
    // bearing: a bare `<DialogClose>` / `<SheetClose>` is the ✕ in a panel
    // corner, and writing it inline (rather than `asChild` around a Button) is
    // the COMMON spelling, not the rare one. See RADIX_DISMISS.
    [RADIX_DISMISS, 'trigger'],
  ]) {
  regex.lastIndex = 0
  let m
  while ((m = regex.exec(src)) !== null) {
    const tag = readOpeningTag(src, m.index)
    const el = m[1]
    // Every branch resolves file-local class constants. Buttons need this as
    // much as fields do — a `className={buttonCls}` trigger is bare text to the
    // regex either way.
    const used = new Set()
    const full = expandTag(tag, consts, used)

    // Report a one-sided ternary against the TAG that resolves through it, not
    // against the `const` line — the tag is where the 36px control renders, and
    // one constant can dress a dozen of them. Gated on `HAS_TAP.test(full)`
    // because a tag that is failing anyway is already in `offenders`; this list
    // is only for the ones the union rule waved through.
    if (constNotes.ternary && HAS_TAP.test(full)) {
      for (const name of used) {
        if (!lopsidedTernary(constNotes.ternary.get(name))) continue
        const at = src.slice(0, m.index).split('\n').length
        const key = `${file}:${at}:${name}`
        if (lopsidedSeen.has(key)) continue
        lopsidedSeen.add(key)
        lopsided.push(
          `${file}:${at}:  <${el} …> is sized through \`${name}\`, a ternary where ` +
            'only SOME branches carry a TAP_* — the other branch renders unsized.',
        )
      }
    }

    if (kind === 'handler') {
      // Not a control by tag name, so ask whether it actually receives a tap.
      // Both halves matter: skipping the tags the passes above already own
      // keeps one fix from being reported as two, and `isTapTarget` rejects a
      // handler whose whole body is `e.stopPropagation()`.
      if (ALREADY_TAG_MATCHED.has(el)) continue
      if (!isTapTarget(tag)) continue
      if (HAS_TAP.test(full)) continue
    } else if (kind === 'trigger') {
      // `asChild` means the child element is the control, and the child is a
      // tag the passes above already own. Only the child-less form renders a
      // Radix-supplied <button> whose size is chosen on THIS tag.
      if (HAS_AS_CHILD.test(tag)) continue
      if (HAS_TAP.test(full)) continue
    } else if (kind === 'control' || kind === 'component') {
      // `asChild` hands the rendering to the child element, so the child IS the
      // control and one of the passes above already owns it — the same
      // structural rule the `trigger` branch has always applied, and it holds
      // for every Radix `asChild` prop, not just a trigger's.
      //
      // Inert on today's tree: no `INTERACTIVE_COMPONENT` or
      // `PRIMITIVE_CONTROL` tag in a covered file carries `asChild` (grepped).
      // It is here for `<DialogPrimitive.Close asChild><Button …>` in
      // `DialogFooter`, where the `<Button>` on the next line is the tag
      // `INTERACTIVE` sizes — reporting the wrapper as well would ask for the
      // same fix twice and put a `tap-ok:` on a control that is not an
      // exception to anything.
      if (kind === 'component' && HAS_AS_CHILD.test(tag)) continue
      if (HAS_TAP.test(full)) continue
    } else {
      if (IS_HIDDEN.test(full) || IS_VISUALLY_HIDDEN.test(full)) continue
      if (IS_DISPLAY_NONE(full)) continue
      if (el === 'select') {
        // NOT `HAS_TAP` — min-height does nothing to a select on iOS.
        if (HAS_SELECT_TAP.test(full)) continue
      } else if (el === 'Textarea') {
        continue // the shared primitive is `min-h-16` (64px) already
      } else if (el === 'textarea') {
        if (HAS_TEXTAREA_TAP.test(full) || HAS_TAP.test(full)) continue
      } else {
        // `<input>` / `<Input>` / `<SelectTrigger>` — min-height works, and
        // beats the primitives' `h-9`.
        if (HAS_TAP.test(full) || HAS_HEIGHT_44.test(full)) continue
      }
    }

    const line = src.slice(0, m.index).split('\n').length
    // An opt-out may live inside the opening tag or on one of the few lines
    // above it, so the window is both: `[line - LOOKBACK, last line of the tag]`.
    //
    // 🚨 The membership test is `reasonedMarkerLines`, NOT `OPT_OUT` against the
    // raw text. Running the regex over raw lines asks "does this LOOK like a
    // marker", which is true of marker-shaped text inside a multi-line template
    // literal — where JS does not treat `//` as a comment at all. Matching it
    // there SUPPRESSES a real 36px control under a green run: the fail-open
    // direction, and the exact bug #1084 shipped in another guard. Asking the
    // stripper instead makes `OPT_OUT` and `tapOkMarkers` agree by construction,
    // which is the lockstep that function's own docblock asks for.
    const tagLastLine = line + tag.split('\n').length - 1
    let optedOut = false
    for (let L = Math.max(1, line - OPT_OUT_LOOKBACK); L <= tagLastLine; L++) {
      if (markerLines.has(L)) { optedOut = true; break }
    }
    if (optedOut) continue

    const why =
      el === 'select'
        ? '  (select: needs h-11, min-h does nothing on iOS)'
        : kind === 'handler'
          ? '  (takes a tap via a handler/role, not by being a button)'
          : kind === 'component'
            ? '  (a control that is a component, not a tag)'
            : kind === 'trigger'
              ? '  (no `asChild`, so Radix renders its own bare <button> — size it here)'
              : ''
    offenders.push(
      `${file}:${line}:  <${el} …>${why}  ${rawLines[line - 1].trim().slice(0, 80)}`,
    )
  }
  }

  // ---- the wrong-constant pass, over the same file ----

  // A native <select> that took a min-height family instead of TAP_SELECT_*.
  for (const sm of src.matchAll(/<(select)\b/g)) {
    const full = expandTag(readOpeningTag(src, sm.index), consts)
    if (MIN_HEIGHT_TAP.test(full) && !SELECT_HEIGHT_TAP.test(full)) {
      const at = src.slice(0, sm.index).split('\n').length
      wrong.push(
        file + ':' + at + ':  <select> carries a min-height TAP_* — WebKit renders it ' +
          '~23px, SMALLER than it started. Use TAP_SELECT_MD (h-11).',
      )
    }
  }

  // A <th>/<td> that takes the tap itself and was given a min-height family.
  // A table-cell's height is decided by the table layout algorithm, which
  // honours `height` as a MINIMUM and ignores `min-height` outright — the same
  // reason TAP_ROW_MD spells its floor `[&>td]:h-11`. Measured in WebKit at 390
  // against a real <table>: 29px before, 29px after TAP_MD, 45px after `h-11`.
  // #1025 shipped three of these.
  for (const cm of src.matchAll(/<(th|td)\b/g)) {
    const full = expandTag(readOpeningTag(src, cm.index), consts)
    if (!MIN_HEIGHT_TAP.test(full)) continue
    if (CELL_HEIGHT_TAP.test(full)) continue
    const at = src.slice(0, cm.index).split('\n').length
    wrong.push(
      file + ':' + at + ':  <' + cm[1] + '> carries a min-height TAP_* — a min-height ' +
        'does not reach a table-cell at all (measured 29px before AND after). ' +
        'Use TAP_CELL_MD (h-11), or TAP_ROW_MD on the <tr> if the ROW is the target.',
    )
  }

  // A <tr> that takes the tap ITSELF and was given a min-height family — the
  // mirror of the cell pass above, one element out. A table row's height is
  // decided by its cells, so a min-height on the <tr> is advisory and moves
  // nothing: measured in WebKit at 390 against a real <table>, 37.5px bare,
  // 37.5px with TAP_MD, 44px with TAP_ROW_MD. Without this arm that fix
  // satisfies HAS_TAP, reads green and leaves a 37px row — the same shape
  // #1025 shipped three of on <th>s before TAP_CELL_MD existed.
  //
  // Gated on isTapTarget so a <tr> that merely inherits a shared class const
  // holding a TAP_* is not reported: the row has to be the thing taking the
  // tap before the constant on it is the wrong one.
  for (const rm of src.matchAll(/<(tr)\b/g)) {
    const tag = readOpeningTag(src, rm.index)
    if (!isTapTarget(tag)) continue
    const full = expandTag(tag, consts)
    if (!MIN_HEIGHT_TAP.test(full)) continue
    if (ROW_HEIGHT_TAP.test(full)) continue
    const at = src.slice(0, rm.index).split('\n').length
    wrong.push(
      file + ':' + at + ':  <tr> takes the tap and carries a min-height TAP_* — a ' +
        'min-height does not reach a table-ROW either (measured 37.5px before AND ' +
        'after). Use TAP_ROW_MD, which puts the floor on the cells ([&>td]:h-11).',
    )
  }

  // An <a>/<Link> given a min-height while still an inline box, where the
  // min-height does not apply at all.
  for (const am of src.matchAll(/<(a|Link|MenuLink)\b/g)) {
    const full = expandTag(readOpeningTag(src, am.index), consts)
    if (!INLINE_INEFFECTIVE_SIZE.test(full)) continue
    if (HAS_BOX.test(full)) continue
    // A parent rendering through Radix Slot (`<Button asChild>`) merges its own
    // classes — `inline-flex` among them — onto THIS element at render, so the
    // box is there even though this tag's class string does not say so. Four
    // correct call sites in the UIR portal are exactly this shape.
    const at = src.slice(0, am.index).split('\n').length
    const above = rawLines.slice(Math.max(0, at - 1 - 6), at - 1).join('\n')
    if (/<[A-Z]\w*[^>]*\basChild\b/.test(above)) continue
    wrong.push(
      file + ':' + at + ':  <' + am[1] + '> has a TAP_* but is still an INLINE box — ' +
        'min-height does not apply to one. Add `inline-flex items-center`.',
    )
  }

  // A constant that does not exist, or is referenced without being imported.
  // Either one is `undefined` at runtime, emits no CSS, and passes every check
  // above because those read the class STRING.
  // Both the import statement and any file-local alias of one of its names
  // (`const TAP = TAP_LG`) count as importing it — the alias resolves to the
  // same constant, and the exam-summary client uses one at 40 call sites.
  const importLine = rawLines.filter((l) => l.includes('@/lib/ui/tap-target')).join(' ')
  const aliased = new Set(
    [...src.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(TAP[\w]*)\s*$/gm)]
      .filter((m) => new RegExp(`\\b${m[2]}\\b`).test(importLine))
      .map((m) => m[1]),
  )
  for (const ident of new Set([...src.matchAll(TAP_IDENT)].map((x) => x[0]))) {
    if (aliased.has(ident)) continue
    if (!TAP_EXPORTS.has(ident)) {
      wrong.push(
        file + ':  references ' + ident + ', which lib/ui/tap-target.ts does not export.',
      )
    } else if (!new RegExp('\\b' + ident + '\\b').test(importLine)) {
      wrong.push(
        file + ':  uses ' + ident + ' without importing it — it is `undefined` at runtime.',
      )
    }
  }
}


// ---- the phone-reachable queue-column pass --------------------------------
//
// A `tap-ok:` is meant to be an EXCEPTION — "this control should not grow, and
// here is why". Five of them (PR #1086) were something else: assertions of
// fact, and the fact was false. Each said a variant of "never rendered below
// md — this is the desktop table", about a `<td>` on a QueuePageShell page.
//
// QueuePageShell's desktop table is NOT an unconditional `hidden md:block`.
// `StatusSection` hides it below `md` only while `mobileView === 'card'`, and
// a page setting `mobileViewToggle` (the switch below `md`) or
// `desktopCardView` (the switch at every size) renders a Cards/Table toggle a
// phone can use to put the dense table on screen — persisted per device in
// localStorage under `queue-view:<storageKey>`, so it survives a reload. The
// shell's own comment calls that toggle "the single way a phone reaches the
// table view at all".
//
// Nothing about the marker gives that away: it reads as an ordinary density
// exception, and catching it means opening the client file two directories
// away and checking two booleans. So the guard owns it. The scan set is
// DERIVED, not listed — the flag is read off the `QueuePageConfig` literal and
// the column files are found by following the client's imports — so a page
// that adopts either flag tomorrow is covered the day it lands, and a column
// file split out of one is covered the moment it is imported.
//
// 🚨 The polarity of this pass is the reverse of every other one here, and it
// is the dangerous direction. Elsewhere a matcher that goes blind reports a
// control as UNFIXED: noisy, safe. Here a matcher that goes blind reports a
// false claim as ABSENT — the marker keeps suppressing a real 36px control and
// the run stays green. Three things hold it up: `tapOkMarkers` reads the spans
// `stripComments` recorded rather than re-deciding what a comment is (so it
// cannot go blind to a marker syntax the stripper handles); the reason matcher
// is table-tested three ways in `scripts/__tests__/tap-target-matchers.test.ts`;
// and `KNOWN_PHONE_REACHABLE_QUEUE_FILES` below asserts the derivation still
// produces the pages it produced when this landed.
//
// What is NOT rejected: the density trade-off itself. "Dense `<td>` — the row
// must not grow" is a legitimate reason on these pages, and it is a DIFFERENT
// reason from "a phone never sees this".
const SOURCE_ROOTS = ['app', 'components', 'lib']
const ALL_SOURCES = []
{
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = `${d}/${e.name}`
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(full)
      } else if (e.name.endsWith('.ts') || e.name.endsWith('.tsx')) ALL_SOURCES.push(full)
    }
  }
  for (const r of SOURCE_ROOTS) walk(r)
}
const SOURCE_SET = new Set(ALL_SOURCES)

const parsed = new Map()
function parse(f) {
  let p = parsed.get(f)
  if (p) return p
  const raw = readFileSync(f, 'utf8')
  const report = {}
  const src = stripComments(raw, report)
  p = { raw, src, spans: report.spans ?? [] }
  parsed.set(f, p)
  return p
}

const importCache = new Map()
function importsOf(f) {
  let out = importCache.get(f)
  if (out) return out
  out = []
  const { src } = parse(f)
  IMPORT_FROM.lastIndex = 0
  let m
  while ((m = IMPORT_FROM.exec(src)) !== null) {
    const t = resolveImportSpec(m[1] ?? m[2], f, (c) => SOURCE_SET.has(c))
    if (t) out.push(t)
  }
  importCache.set(f, out)
  return out
}

// Read off the comment-stripped source: a flag inside a commented-out config
// is not a flag.
const flaggedClients = ALL_SOURCES.filter((f) => QUEUE_VIEW_FLAG.test(parse(f).src))

// Forward import closure from every flagged page. A column file is almost
// always a direct import, but the closure costs nothing and covers the shape
// where a client imports a barrel that re-exports the columns.
const reachableFromFlagged = new Set(flaggedClients)
const stack = [...flaggedClients]
while (stack.length > 0) {
  for (const t of importsOf(stack.pop())) {
    if (reachableFromFlagged.has(t)) continue
    reachableFromFlagged.add(t)
    stack.push(t)
  }
}

// `ColumnDef` alone is ambiguous — `lib/dashboard/csv-export` exports one too,
// and every queue page imports BOTH. Pairing the declaration with an actual
// resolved edge to the queue-page types module is what separates a column
// RENDER (JSX, tappable) from a CSV column (a string getter, not a control).
const QUEUE_TYPES_MODULE = 'components/admin/queue-page/types.ts'
const PHONE_REACHABLE_QUEUE_FILES = [
  ...new Set([
    ...flaggedClients,
    ...[...reachableFromFlagged].filter(
      (f) =>
        // The shell's own components are not a consumer's column config, and
        // their breakpoint reasoning is the thing being relied on here.
        !f.startsWith('components/admin/queue-page/') &&
        QUEUE_COLUMN_DECL.test(parse(f).src) &&
        importsOf(f).includes(QUEUE_TYPES_MODULE),
    ),
  ]),
].sort()

// The anti-blindness control, and the reason it is a LIST of files rather than
// a count: every step of the derivation above is a matcher that can quietly
// stop matching — the flag regex, the import regex, the specifier resolver,
// the types-module path. Any one of them going blind yields a SMALLER set, and
// a smaller set here reads as "no false claims found". So the pages this pass
// was built against are named, and the run fails if the derivation stops
// producing one.
//
// A page legitimately dropping `mobileViewToggle` / `desktopCardView`, or a
// column file being renamed or merged away, is a real change — remove the
// entry here in the same commit and say why. That edit is the record that a
// human looked, exactly as with COVERAGE_FLOOR above.
const KNOWN_PHONE_REACHABLE_QUEUE_FILES = [
  // The pages that set a flag.
  'app/dashboard/admin/clients/detachments/DetachmentsClient.tsx',
  'app/dashboard/admin/clients/idof/(hub)/augmentation/AugmentationQueueClient.tsx',
  'app/dashboard/admin/deployment/guard-movement/GuardMovementClient.tsx',
  'app/dashboard/admin/website-leads/configs.tsx',
  'app/dashboard/reports/admin/sa-payroll/SaPayrollClient.tsx',
  // The column / mobile-field configs those pages render through. The first
  // three are the files #1086 fixed.
  'app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-queue-config.tsx',
  'app/dashboard/admin/clients/detachments/detachment-config.tsx',
  'app/dashboard/admin/deployment/guard-movement/guard-movement-config.tsx',
  'app/dashboard/reports/admin/sa-payroll/queue-config.tsx',
]
const derivedQueueFiles = new Set(PHONE_REACHABLE_QUEUE_FILES)
const lostQueueFiles = KNOWN_PHONE_REACHABLE_QUEUE_FILES.filter((f) => !derivedQueueFiles.has(f))
if (lostQueueFiles.length > 0) {
  console.error(
    '✖ The phone-reachable queue-page derivation stopped producing file(s) it\n' +
      '  is known to cover:\n\n' +
      lostQueueFiles.map((f) => '  ' + f).join('\n') +
      '\n\nThis pass rejects a `tap-ok:` that excuses a control by claiming a phone\n' +
      'cannot reach it, on a page where a phone can. Its scan set is derived —\n' +
      'flag regex -> import graph -> column-config test — and every step of that\n' +
      'can go blind, which produces a SMALLER set and a green run.\n\n' +
      'If the page really did drop `mobileViewToggle` / `desktopCardView`, or the\n' +
      'file was renamed or merged away, remove it from\n' +
      'KNOWN_PHONE_REACHABLE_QUEUE_FILES in scripts/check-shell-tap-targets.mjs\n' +
      'and say why in the commit message.',
  )
  process.exit(1)
}

const falseClaims = []
for (const file of PHONE_REACHABLE_QUEUE_FILES) {
  const { raw, src, spans } = parse(file)
  for (const { line, reason } of tapOkMarkers(raw, src, spans)) {
    if (!PHONE_REACHABILITY_CLAIM.test(reason)) continue
    falseClaims.push(`${file}:${line}:  ${reason.slice(0, 150)}`)
  }
}


if (lopsided.length > 0) {
  console.error('⚠ One-sided ternary class constant(s) — passing on the UNION:\n')
  for (const l of lopsided) console.error('  ' + l)
  console.error(
    '\nlocalClassConsts reads a `cond ? cn(…, TAP_MD) : cn(…)` as the union of both\n' +
      'branches, because the question these matchers ask is "is a tap constant\n' +
      'present", not "which branch renders". So the tag passes, and on the other\n' +
      'branch the control is still 36px.\n\n' +
      'This is a WARNING, not a failure, because a branch legitimately may carry\n' +
      'no size — an `sr-only` half whose <label> is the real target, or a branch\n' +
      'that renders no box at all. Either put the constant outside the ternary\n' +
      '(`cn(cond ? a : b, TAP_MD)`, which states it once and is what the call\n' +
      'site should usually say anyway), or add it to the bare branch.\n',
  )
}

if (missing.length > 0) {
  console.error('✖ File(s) in the tap-target allowlist no longer exist:\n')
  for (const f of missing) console.error('  ' + f)
  console.error(
    '\nA renamed or deleted file silently drops it from this guard.\n' +
      'Update the allowlists in scripts/check-shell-tap-targets.mjs.',
  )
  process.exit(1)
}

if (wrong.length > 0) {
  console.error('✖ Interactive element(s) sized with the WRONG constant:\n')
  for (const w of wrong) console.error('  ' + w)
  console.error(
    '\nThese already carry a TAP_* constant, so the pass below is happy — and the\n' +
      'control is still not 44px where it counts. Each of these has shipped, or\n' +
      'come within a review of shipping:\n\n' +
      '  <select>  min-height is IGNORED by WebKit, which throws the padding away\n' +
      '      with it — a select "fixed" with TAP_MD measures ~23px on an iPhone,\n' +
      '      SMALLER than the 36px it started at, while Chromium, a desktop\n' +
      '      screenshot and getBoundingClientRect all report a clean 44px.\n' +
      '      Use TAP_SELECT_ALWAYS / _SM / _MD / _LG (`h-11`).\n' +
      '      Corollary: never append a TAP_* to a shared file-local class const\n' +
      '      that dresses BOTH inputs and a select. Split the const instead.\n\n' +
      '  <th>/<td> a table-cell height is decided by the table layout algorithm,\n' +
      '      which honours `height` as a MINIMUM and ignores `min-height`. So a\n' +
      '      sortable header "fixed" with TAP_MD moves by ZERO pixels — measured\n' +
      '      29px before and 29px after in WebKit at 390, against 45px for h-11.\n' +
      '      Use TAP_CELL_MD. If the whole ROW is the tap target, put TAP_ROW_MD\n' +
      '      on the <tr> instead — it floors every cell via [&>td].\n\n' +
      '  <tr>      the ROW is the same fact one element out: a min-height on a\n' +
      '      table-row is advisory and moves nothing — measured 37.5px before AND\n' +
      '      after TAP_MD, against 44px for TAP_ROW_MD, whose floor is on the\n' +
      '      CELLS ([&>td]:h-11).\n\n' +
      '  <a>       a non-replaced inline box ignores min-height outright — 18.84px\n' +
      '      measured. Add `inline-flex items-center`. Where the anchor sits in\n' +
      '      flow content rather than inside a flex/grid parent, add `md:inline`\n' +
      '      as well: the display change is NOT breakpointed and moves desktop by\n' +
      '      ~5px per anchor.\n\n' +
      '  a missing import, or a constant that does not exist — both interpolate to\n' +
      '      `undefined`, emit no CSS at all, and satisfy every check below\n' +
      '      because those read the class STRING. There is no TAP_ROW_SM.',
  )
  process.exit(1)
}

if (falseClaims.length > 0) {
  console.error(
    '✖ tap-ok marker(s) excusing a control the phone CAN reach:\n',
  )
  for (const c of falseClaims) console.error('  ' + c)
  console.error(
    '\nEach of these files supplies a ColumnDef render or mobileFields entry to\n' +
      'a QueuePageShell page that sets `mobileViewToggle` or `desktopCardView`.\n' +
      'On such a page the dense desktop table is NOT desktop-only: StatusSection\n' +
      'hides it below md only while mobileView === \'card\', and the Cards/Table\n' +
      'toggle those flags render is, in the shell\'s own words, "the single way a\n' +
      'phone reaches the table view at all" — persisted per device, so it\n' +
      'survives a reload. The reason given is therefore not an exception; it is\n' +
      'a statement that is false, and it is suppressing a real 36px target.\n\n' +
      'Two ways out, and only two:\n' +
      '  - size the control. TAP_MD reverts at md, so the desktop row does not\n' +
      '    move. A bare inline <a> needs `inline-flex items-center md:inline`\n' +
      '    alongside it — a non-replaced inline box ignores min-height. The\n' +
      '    precedent is guard-movement-config.tsx, where the identical guard-name\n' +
      '    link on a page with the same flags is already TAP_MD\'d.\n' +
      '  - keep the exception and rewrite the reason to say what is actually\n' +
      '    true. "Dense <td> — growing it inflates every row, and the card view\n' +
      '    is the phone-sized copy of this link" is a real trade-off and passes.\n' +
      '    What does not pass is claiming the phone never gets here.',
  )
  process.exit(1)
}
if (offenders.length > 0) {
  console.error('✖ Interactive element(s) without a 44px tap target:\n')
  for (const o of offenders) console.error('  ' + o)
  console.error(
    '\nThese files are the app shell chrome and the phone-first guard / SA\n' +
      'portals — the surfaces a thumb actually lands on. Add the constant from\n' +
      "`lib/ui/tap-target.ts` that matches THIS PAGE's own layout switch:\n" +
      '  TAP_ALWAYS / TAP_ICON_ALWAYS  — page has NO layout switch (most portal pages)\n' +
      '  TAP_SM     / TAP_ICON_SM      — page switches at `sm`\n' +
      '  TAP_MD     / TAP_ICON_MD      — page switches at `md` (= TAP / TAP_ICON)\n' +
      '  TAP_LG     / TAP_ICON_LG      — page switches at `lg`\n' +
      'Pick by finding the class that actually swaps the layout (a `hidden\n' +
      'md:table` paired with a `md:hidden` card list, a `useTableView` hook).\n' +
      "If there isn't one, the page doesn't have one — use TAP_ALWAYS.\n" +
      'The `_ICON` variants add min-width, for square icon-only buttons.\n' +
      'Pair with `inline-flex items-center` on anything not already a flex or\n' +
      'block box, or min-height has no visible effect.\n\n' +
      'If the element genuinely should not grow — a control in a dense `<td>`\n' +
      'whose row must not grow, a `hidden md:block` desktop-only wrapper, a\n' +
      'stretched `absolute inset-0` overlay whose card is the real target, a\n' +
      'full-screen backdrop, an inline prose link mid-sentence — say so in\n' +
      'place:  {/* tap-ok: <reason> */}\n\n' +
      'FORM FIELDS take the same constants, with one exception:\n' +
      '  <input> / <textarea>  — min-height works, and beats the shared\n' +
      "      primitives' `h-9` / `h-16`. Use the plain TAP_* family.\n" +
      '  <select>              — min-height is IGNORED by WebKit (iOS Safari),\n' +
      '      which also discards the padding, leaving a ~23px control. Only\n' +
      '      `height` lands. Use TAP_SELECT_ALWAYS / _SM / _MD / _LG (`h-11`).\n' +
      '      A Chromium screenshot will show 44px either way — check WebKit.\n' +
      '  A checkbox/radio whose wrapping <label> is the real target is `sr-only`\n' +
      '      and skipped; size the label instead (`px-4 py-3` = 44px, see\n' +
      "      mcdonalds/inspection/new/SAInspectionSPForm.tsx's CheckRow).",
  )
  process.exit(1)
}

// Every group is named here on purpose: this line is how a reader learns what
// the run actually covered, and a group missing from it reads as a group the
// guard does not check. #1018 shipped exactly that — AWOL_REVIEW_FILES was in
// COVERED_FILES but not in this string, so its 12 files were being CHECKED and
// not REPORTED, and the run printed a total 12 higher than its own breakdown.
// It was caught by a human adding the numbers up. So the check is mechanical
// now: the breakdown must reconcile with the total, or the guard fails.
const GROUPS = [
  ['shell', SHELL_FILES],
  ['guard-portal', GUARD_PORTAL_FILES],
  ['SA-portal', SA_PORTAL_FILES],
  ['shared-picker', SHARED_PICKER_FILES],
  ['queue-shell', QUEUE_SHELL_FILES],
  ['experience', EXPERIENCE_FILES],
  ['ui-primitive', PRIMITIVE_FILES],
  ['card-surface', CARD_FILES],
  ['awol-review', AWOL_REVIEW_FILES],
  ['admin-callsite', ADMIN_CALLSITE_FILES],
  ['admin-root', ADMIN_ROOT_FILES],
  ['uir-stats', UIR_STATS_FILES],
  ['phone-root', PHONE_ROOT_FILES],
  ['ci-stats', CI_STATS_FILES],
  ['admin-section', ADMIN_SECTION_FILES],
  ['phone-surface', PHONE_SURFACE_FILES],
  ['dashboard-surface', DASHBOARD_SURFACE_FILES],
  ['admin-surface', ADMIN_COMPONENT_FILES],
  ['reports-surface', REPORTS_COMPONENT_FILES],
  ['movements-surface', MOVEMENTS_COMPONENT_FILES],
  ['guard-requests-surface', GUARD_REQUEST_COMPONENT_FILES],
]

const unique = new Set(COVERED_FILES)
const declared = new Set(GROUPS.flatMap(([, g]) => g))
if (declared.size !== unique.size) {
  console.error(
    `✖ The summary breakdown does not reconcile with COVERED_FILES: ` +
      `${declared.size} file(s) named in GROUPS vs ${unique.size} actually scanned.\n\n` +
      'A group added to COVERED_FILES but not to GROUPS is checked and never\n' +
      'reported — the run prints a total above a breakdown that does not sum to\n' +
      'it, and nothing fails. Add the group to GROUPS above.',
  )
  process.exit(1)
}

// The directory-derived groups overlap the file lists above, so report both
// their own size and what they ADD; otherwise the breakdown does not sum to the
// total. Counted sequentially against everything already named, so the printed
// parts add up exactly even if two of them ever came to share a file — which
// `dashboard-surface` already does (`CardMenu.tsx` is also in `card-surface`,
// and `ArrivalSoundoffSection` / `DarEnrollmentSection` are in the shared
// picker list).
const DERIVED = new Set(["admin-section", "phone-surface", "dashboard-surface", "admin-surface", "reports-surface", "movements-surface", "guard-requests-surface"])
const namedSoFar = new Set(GROUPS.filter(([n]) => !DERIVED.has(n)).flatMap(([, g]) => g))
const derivedParts = []
for (const [name, group] of GROUPS.filter(([n]) => DERIVED.has(n))) {
  const added = group.filter((f) => !namedSoFar.has(f))
  for (const f of added) namedSoFar.add(f)
  derivedParts.push(
    `${added.length} ${name} (of ${group.length}, ${group.length - added.length} already listed above)`,
  )
}
console.log(
  `✔ All interactive elements and form fields are 44px-safe (` +
    GROUPS.filter(([n]) => !DERIVED.has(n))
      .map(([n, g]) => `${g.length} ${n}`)
      .join(" + ") +
    " + " +
    derivedParts.join(" + ") +
    ` files = ${unique.size} total).`,
)
// Printed on its own line because this set is DERIVED, not listed: the number
// is how a reader sees that the derivation still found the pages, and a drop
// in it is the symptom KNOWN_PHONE_REACHABLE_QUEUE_FILES above fails on.
console.log(
  `  ${PHONE_REACHABLE_QUEUE_FILES.length} of them supply a ColumnDef/mobileFields render to a queue page a phone can ` +
    `switch into table view; none excuses a control by claiming a phone cannot reach it.`,
)
