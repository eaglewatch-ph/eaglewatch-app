import type { AnomalyRule } from './types'
import { requestsRule } from './rules/requests'
import { sevenDayDecisionsWaitingRule } from './rules/seven-day-decisions-waiting'
import { silentRule } from './rules/silent'
import { soundoffsHiddenRule } from './rules/soundoffs-hidden'
import { unaccountedRule } from './rules/unaccounted'
import { fatigueRule } from './rules/fatigue'
import { understaffedRule } from './rules/understaffed'
import { backlogRule } from './rules/backlog'
import { stalledDisciplineRule } from './rules/stalled-discipline'
import { manhoursRule } from './rules/manhours'
import { idofHoursDriftRule } from './rules/idof-hours-drift'
import { manhourChangeWithoutIdofRule } from './rules/manhour-change-without-idof'
import { nameHygieneRule } from './rules/name-hygiene'
import { profileCompletenessRule } from './rules/profile-completeness'
import { staleOutNoMovementRule } from './rules/stale-out-no-movement'
import { overdueOutGuardsRule } from './rules/overdue-out-guards'
import { orphanedAccountsRule } from './rules/orphaned-accounts'
import { staleLeadsRule } from './rules/stale-leads'
import { trainingRefresherRule } from './rules/training-refresher'
import { stormSignalRule } from './rules/storm-signal'
import { missingCiRecipientsRule } from './rules/missing-ci-recipients'
import { guardsTerminatedDetachmentRule } from './rules/guards-terminated-detachment'
import { notificationMisconfigRule } from './rules/notification-misconfig'
import { notificationKindDisabledRule } from './rules/notification-kind-disabled'
import { missingDdoRule } from './rules/missing-ddo'
import { cronHealthRule } from './rules/cron-health'
import { rosterImportOpenRunRule } from './rules/roster-import-open-run'
import { licenceNoReturnPathRule } from './rules/licence-no-return-path'
import { closedStoreActiveGuardsRule } from './rules/closed-store-active-guards'
import { dayoffConflictRule } from './rules/dayoff-conflict'
import { saIncompleteDutiesRule } from './rules/sa-incomplete-duties'
import { saIdlePctRule } from './rules/sa-idle-pct'
import { awolBatchBehindRule } from './rules/awol-batch-behind'
import { awolLettersReturnedRule } from './rules/awol-letters-returned'
import { awolMailedNoOutcomeRule } from './rules/awol-mailed-no-outcome'
import { inspectionZeroChecksRule } from './rules/inspection-zero-checks'
import { inspectionBelowTargetStreakRule } from './rules/inspection-below-target-streak'
import { onDutyUnclosedLeaveRule } from './rules/onduty-unclosed-leave'
import { mistaggedSinglePostRule } from './rules/mistagged-single-post'
import { endedManhoursStillActiveRule } from './rules/ended-manhours-still-active'
import { accessibilityComplianceRule } from './rules/accessibility-compliance'
import { longCommuteRule } from './rules/long-commute'
import { augmentationLingeringRule } from './rules/augmentation-lingering'
import { augmentationZeroDtrRule } from './rules/augmentation-zero-dtr'
import { rehiredAfterAwolRule } from './rules/rehired-after-awol'
import { misfiledGuardsRule } from './rules/misfiled-guards'
import { gpsMisfiledSoundoffsRule } from './rules/gps-misfiled-soundoffs'
import { soundoffDoubleSubmitsRule } from './rules/soundoff-double-submits'
import { wronglyPinnedDetachmentsRule } from './rules/wrongly-pinned-detachments'
import { duplicateStoresRule } from './rules/duplicate-stores'
import { shiftChangesToReviewRule } from './rules/shift-changes-to-review'
import { permanentOutSupervisorRule } from './rules/permanent-out-supervisor'
import { onDutyMissingGuardCodeRule } from './rules/onduty-missing-guard-code'
import { activeGuardsNoStoreRule } from './rules/active-guards-no-store'
import { unlinkedManpowerNamesRule } from './rules/unlinked-manpower-names'
import { slotTerminalGuardsRule } from './rules/slot-terminal-guards'
import { experienceDrainRule } from './rules/experience-drain'
import { belowSiteMinimumRule } from './rules/below-site-minimum'
import { doc201ExpiredLoadRule } from './rules/doc201-expired-load'
import { doc201SevereGuardsRule } from './rules/doc201-severe-guards'
import { doc201BacklogRisingRule } from './rules/doc201-backlog-rising'
import { doc201RenewalAgingRule } from './rules/doc201-renewal-aging'
import { doc201RenewalStuckClaimRule } from './rules/doc201-renewal-stuck-claim'
import { doc201RejectedNotResubmittedRule } from './rules/doc201-rejected-not-resubmitted'
import { episodeMissingDateRule } from './rules/episode-missing-date'
import { longBackoutRule } from './rules/long-backout'
import { doc201ColumnStaleRule } from './rules/doc201-column-stale'
import { unbackedPriorCodesRule } from './rules/unbacked-prior-codes'
import { terminalGuardActivityRule } from './rules/terminal-guard-activity'
import { neverFiledAttendanceRule } from './rules/never-filed-attendance'
import { biometricsStalenessRule } from './rules/biometrics-staleness'
import { exitSpikeRule } from './rules/exit-spike'
import { noMainOfficeRule } from './rules/no-main-office'
import { masterSheetDifferencesRule } from './rules/master-sheet-differences'

export const ANOMALY_RULES: AnomalyRule[] = [
  // neverFiledAttendanceRule sits beside silentRule deliberately: it covers the
  // sites silentRule excludes by design (those that have never filed at all).
  // biometricsStalenessRule completes the set: silent/never-filed both scope to
  // phone_soundoff sites, so without it the biometrics fleet has no coverage rule.
  silentRule, neverFiledAttendanceRule, biometricsStalenessRule, soundoffsHiddenRule, unaccountedRule, understaffedRule, requestsRule,
  sevenDayDecisionsWaitingRule,
  fatigueRule, manhoursRule, idofHoursDriftRule, manhourChangeWithoutIdofRule, backlogRule, stalledDisciplineRule,
  nameHygieneRule, profileCompletenessRule, staleOutNoMovementRule, overdueOutGuardsRule,
  orphanedAccountsRule, trainingRefresherRule, staleLeadsRule, stormSignalRule,
  missingCiRecipientsRule, guardsTerminatedDetachmentRule, notificationMisconfigRule,
  notificationKindDisabledRule,
  missingDdoRule,
  cronHealthRule,
  // The weekly roster import is an owner-run script (no cron heartbeat): a run idle for more than 6 h is flagged here.
  rosterImportOpenRunRule,
  // Expired-licence duty block: people on a loan / leave / day-off the automatic paths cannot return (licence_posting_gap).
  licenceNoReturnPathRule,
  closedStoreActiveGuardsRule,
  dayoffConflictRule,
  saIncompleteDutiesRule,
  saIdlePctRule,
  awolBatchBehindRule,
  awolLettersReturnedRule,
  awolMailedNoOutcomeRule,
  inspectionZeroChecksRule,
  inspectionBelowTargetStreakRule,
  onDutyUnclosedLeaveRule,
  mistaggedSinglePostRule,
  endedManhoursStillActiveRule,
  accessibilityComplianceRule,
  longCommuteRule,
  augmentationLingeringRule,
  augmentationZeroDtrRule,
  rehiredAfterAwolRule,
  misfiledGuardsRule,
  // Sibling of the rule above, but grounded in measured GPS rather than filing
  // habit — it catches the case where the guard's HOME is right and the
  // sound-off row is wrong, which misfiledGuardsRule is structurally blind to.
  gpsMisfiledSoundoffsRule,
  // Another sound-off-row repair: the same sound-off filed twice (under 6h
  // apart). Super-admin only — its drill-down is the Sound-off Duplicates page.
  soundoffDoubleSubmitsRule,
  // The store-level half of the same question. A far sound-off is either a
  // misfiling guard (rule above) or a wrongly-pinned site (this one); the two
  // are indistinguishable per row, so this rule owns the store-level test and
  // the rule above suppresses whatever it confirms.
  wronglyPinnedDetachmentsRule,
  // Store-level data hygiene, like the pin rule above: two active records for
  // one physical store split its guards/sound-offs/DTR across two ids.
  duplicateStoresRule,
  // Another detachment-data review queue: SA shift-time edits nobody has looked at.
  shiftChangesToReviewRule,
  permanentOutSupervisorRule,
  onDutyMissingGuardCodeRule,
  activeGuardsNoStoreRule,
  unlinkedManpowerNamesRule,
  slotTerminalGuardsRule,
  experienceDrainRule,
  belowSiteMinimumRule,
  doc201ExpiredLoadRule,
  doc201SevereGuardsRule,
  // The derivative of doc201ExpiredLoadRule: that one flags SIZE, this one
  // flags DIRECTION. A big pile that is shrinking is work in progress.
  doc201BacklogRisingRule,
  doc201RenewalAgingRule,
  // A decision that died half-way: approved, claim still set, nothing applied (#2745).
  doc201RenewalStuckClaimRule,
  // Sibling of the rule above: that one flags a submission still awaiting a
  // decision; this one flags the aftermath of a decision — a rejection
  // nobody ever came back to fix.
  doc201RejectedNotResubmittedRule,
  doc201ColumnStaleRule,
  episodeMissingDateRule,
  longBackoutRule,
  unbackedPriorCodesRule,
  terminalGuardActivityRule,
  exitSpikeRule,
  // Pooled staffing counts SAs only at the Eaglewatch main office: with none marked, SAs count nowhere.
  noMainOfficeRule,
  // The daily master sheet check: where the Google master sheet and the app disagree (saved check only).
  masterSheetDifferencesRule,
]
