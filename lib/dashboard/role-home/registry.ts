// lib/dashboard/role-home/registry.ts
import type { RoleHomeCardDef } from './types'
import SitesBoardCard from '@/components/supervisors-portal/cards/SitesBoardCard'
import WhereToReportCard from '@/components/guard-home/cards/WhereToReportCard'
import EmergencyContactsCard from '@/components/guard-home/cards/EmergencyContactsCard'
import DutyStreakCard from '@/components/guard-home/cards/DutyStreakCard'
import YearsOfServiceCard from '@/components/guard-home/cards/YearsOfServiceCard'
import HoursThisPeriodCard from '@/components/guard-home/cards/HoursThisPeriodCard'
import AttendanceBadgeCard from '@/components/guard-home/cards/AttendanceBadgeCard'
import TrainingCard from '@/components/guard-home/cards/TrainingCard'
import RequestsCard from '@/components/guard-home/cards/RequestsCard'
import RecentSoundoffsCard from '@/components/guard-home/cards/RecentSoundoffsCard'
import UirsCard from '@/components/guard-home/cards/UirsCard'
import ManpowerCard from '@/components/guard-home/cards/ManpowerCard'
import NextDayOffCard from '@/components/guard-home/cards/NextDayOffCard'
import DocExpiryCard from '@/components/guard-home/cards/DocExpiryCard'
import GuardInboxCard from '@/components/guard-home/cards/GuardInboxCard'
import CoverageHealthCard from '@/components/supervisors-portal/cards/CoverageHealthCard'
import OutGuardsCard from '@/components/supervisors-portal/cards/OutGuardsCard'
import PendingRequestsCard from '@/components/supervisors-portal/cards/PendingRequestsCard'
import DarDetailCard from '@/components/supervisors-portal/cards/DarDetailCard'
import SoundoffComplianceCard from '@/components/supervisors-portal/cards/SoundoffComplianceCard'
import AuditsSlaCard from '@/components/supervisors-portal/cards/AuditsSlaCard'
import FatigueCard from '@/components/supervisors-portal/cards/FatigueCard'
import AllowanceCard from '@/components/supervisors-portal/cards/AllowanceCard'
import ExpiringDocsCard from '@/components/supervisors-portal/cards/ExpiringDocsCard'
import OnboardingCard from '@/components/supervisors-portal/cards/OnboardingCard'
import DayOffsCard from '@/components/supervisors-portal/cards/DayOffsCard'
import BirthdaysCard from '@/components/supervisors-portal/cards/BirthdaysCard'
import IncidentsCard from '@/components/supervisors-portal/cards/IncidentsCard'
import InboxCard from '@/components/supervisors-portal/cards/InboxCard'
import SaDutyTodayCard from '@/components/sa-home/cards/DutyTodayCard'
import SaUirQueueCard from '@/components/sa-home/cards/UirQueueCard'
import SaTamperRiskCard from '@/components/sa-home/cards/TamperRiskCard'
import SaPayrollStatusCard from '@/components/sa-home/cards/PayrollStatusCard'
import SaSignedDmcDueCard from '@/components/sa-home/cards/SignedDmcDueCard'
import SaInspectionsFiledCard from '@/components/sa-home/cards/InspectionsFiledCard'
import SaIncidentsCard from '@/components/sa-home/cards/IncidentsCard'
import SaInboxCard from '@/components/sa-home/cards/SaInboxCard'
import SaStoresBoardCard from '@/components/sa-home/cards/StoresBoardCard'
import SaNonComplianceCard from '@/components/sa-home/cards/NonComplianceCard'
import SaManhourDeviationCard from '@/components/sa-home/cards/ManhourDeviationCard'
import SaInspectionStalenessCard from '@/components/sa-home/cards/InspectionStalenessCard'
import SaManpowerIdofCard from '@/components/sa-home/cards/ManpowerIdofCard'
import SaCoverageSparklineCard from '@/components/sa-home/cards/CoverageSparklineCard'
import SaGuardsOnTerminatedDetachmentsCard from '@/components/sa-home/cards/GuardsOnTerminatedDetachmentsCard'
import SaClosedStoresActiveGuardsCard from '@/components/sa-home/cards/ClosedStoresActiveGuardsCard'
import SaEndedManhoursCard from '@/components/sa-home/cards/EndedManhoursCard'
import SaOnDutyMissingGuardCodeCard from '@/components/sa-home/cards/OnDutyMissingGuardCodeCard'
import DoNeedsActionCard from '@/components/disciplineofficer/cards/NeedsActionCard'
import DoStalledCard from '@/components/disciplineofficer/cards/StalledCard'
import DoAwaitingIasCard from '@/components/disciplineofficer/cards/AwaitingIasCard'
import DoBiometricPendingCard from '@/components/disciplineofficer/cards/BiometricPendingCard'
import DoRecentActionsCard from '@/components/disciplineofficer/cards/RecentActionsCard'
import DoNewCasesCard from '@/components/disciplineofficer/cards/NewCasesCard'
import DoActionedRateCard from '@/components/disciplineofficer/cards/ActionedRateCard'
import DoRtbDueCard from '@/components/disciplineofficer/cards/RtbDueCard'
import DoTopDetachmentsCard from '@/components/disciplineofficer/cards/TopDetachmentsCard'
import DoTopSupervisorsCard from '@/components/disciplineofficer/cards/TopSupervisorsCard'
import DoBySourceCard from '@/components/disciplineofficer/cards/BySourceCard'
import DoRecentlyVoidedCard from '@/components/disciplineofficer/cards/RecentlyVoidedCard'

/** All role-home cards across roles, in spec display order. (Guard/SA/DO cards land in later phases.) */
export const ROLE_HOME_CARDS: RoleHomeCardDef[] = [
  { key: 'sup-sites-board', title: 'My Sites', roles: ['supervisor'], span: 2, Component: SitesBoardCard },
  { key: 'sup-coverage-health', title: 'Coverage', roles: ['supervisor'], Component: CoverageHealthCard },
  { key: 'sup-out-guards', title: 'Out Guards', roles: ['supervisor'], Component: OutGuardsCard },
  { key: 'sup-pending-requests', title: 'Requests', roles: ['supervisor'], span: 2, Component: PendingRequestsCard },
  { key: 'sup-dar-detail', title: "Today's DAR", roles: ['supervisor'], span: 2, Component: DarDetailCard },
  { key: 'sup-soundoff-compliance', title: 'Sound-off (7-day)', roles: ['supervisor'], Component: SoundoffComplianceCard },
  { key: 'sup-audits-sla', title: 'Audits to Justify', roles: ['supervisor'], Component: AuditsSlaCard },
  { key: 'sup-fatigue', title: 'Fatigue Watch', roles: ['supervisor'], Component: FatigueCard },
  { key: 'sup-allowance', title: 'My Allowance', roles: ['supervisor'], Component: AllowanceCard },
  { key: 'sup-expiring-docs', title: 'Expiring Docs', roles: ['supervisor'], Component: ExpiringDocsCard },
  { key: 'sup-onboarding', title: 'Onboarding', roles: ['supervisor'], Component: OnboardingCard },
  { key: 'sup-day-offs', title: 'Off Today', roles: ['supervisor'], Component: DayOffsCard },
  { key: 'sup-birthdays', title: 'Birthdays', roles: ['supervisor'], Component: BirthdaysCard },
  { key: 'sup-incidents', title: 'Recent Incidents', roles: ['supervisor'], span: 2, Component: IncidentsCard },
  { key: 'sup-inbox', title: 'Inbox', roles: ['supervisor'], Component: InboxCard },
  { key: 'gd-where-to-report', title: 'Where to report', roles: ['guard'], span: 2, Component: WhereToReportCard },
  { key: 'gd-manpower', title: 'SA manpower', roles: ['guard'], Component: ManpowerCard },
  { key: 'gd-years-of-service', title: 'Years of Service', roles: ['guard'], Component: YearsOfServiceCard },
  { key: 'gd-streak', title: 'Duty Streak', roles: ['guard'], Component: DutyStreakCard },
  { key: 'gd-hours', title: 'Hours', roles: ['guard'], Component: HoursThisPeriodCard },
  { key: 'gd-training', title: 'Training', roles: ['guard'], Component: TrainingCard },
  { key: 'gd-requests', title: 'My Requests', roles: ['guard'], Component: RequestsCard },
  { key: 'gd-recent-soundoffs', title: 'Recent Sound-offs', roles: ['guard'], Component: RecentSoundoffsCard },
  { key: 'gd-uirs', title: 'My UIRs', roles: ['guard'], Component: UirsCard },
  { key: 'gd-next-day-off', title: 'Next Day-off', roles: ['guard'], Component: NextDayOffCard },
  { key: 'gd-doc-expiry', title: 'Expiring Docs', roles: ['guard'], Component: DocExpiryCard },
  { key: 'gd-attendance', title: 'Attendance', roles: ['guard'], Component: AttendanceBadgeCard },
  { key: 'gd-emergency', title: 'Emergency', roles: ['guard'], Component: EmergencyContactsCard },
  { key: 'gd-inbox', title: 'Inbox', roles: ['guard'], Component: GuardInboxCard },
  // SA home (Phase 3) — full display order (Tasks D + E; sa-coverage-sparkline added in Task G)
  { key: 'sa-duty-today',           title: 'My duty today',      roles: ['sa'], span: 2, Component: SaDutyTodayCard },
  { key: 'sa-stores-board',         title: 'My stores',          roles: ['sa'], span: 2, Component: SaStoresBoardCard },
  { key: 'sa-uir-queue',            title: 'UIR review queue',   roles: ['sa'],          Component: SaUirQueueCard },
  { key: 'sa-inspection-staleness', title: 'Inspection rounds',  roles: ['sa'],          Component: SaInspectionStalenessCard },
  { key: 'sa-noncompliance',        title: 'Non-compliance',     roles: ['sa'],          Component: SaNonComplianceCard },
  { key: 'sa-tamper-risk',          title: 'Tamper-risk',        roles: ['sa'],          Component: SaTamperRiskCard },
  { key: 'sa-manhour-deviation',    title: 'Manhour deviation',  roles: ['sa'],          Component: SaManhourDeviationCard },
  { key: 'sa-payroll',              title: 'Payroll status',     roles: ['sa'],          Component: SaPayrollStatusCard },
  { key: 'sa-signed-dmc-due',       title: 'Signed DMCs due',    roles: ['sa'],          Component: SaSignedDmcDueCard },
  { key: 'sa-inspections-filed',    title: 'Inspections filed',  roles: ['sa'],          Component: SaInspectionsFiledCard },
  { key: 'sa-incidents',            title: 'Critical incidents', roles: ['sa'], span: 2, Component: SaIncidentsCard },
  { key: 'sa-manpower-idof',        title: 'Manpower vs IDOF',    roles: ['sa'],          Component: SaManpowerIdofCard },
  { key: 'sa-guards-terminated',    title: 'Terminated-detachment guards', roles: ['sa'], Component: SaGuardsOnTerminatedDetachmentsCard },
  { key: 'sa-closed-store-guards',   title: 'Closed-store guards',           roles: ['sa'], Component: SaClosedStoresActiveGuardsCard },
  { key: 'sa-ended-manhours',        title: 'Manhours ended',                roles: ['sa'], Component: SaEndedManhoursCard },
  { key: 'sa-onduty-missing-guard-code', title: 'Guards without a guard code', roles: ['sa'], Component: SaOnDutyMissingGuardCodeCard },
  { key: 'sa-coverage-sparkline',  title: 'Coverage trend',      roles: ['sa'], span: 2, Component: SaCoverageSparklineCard },
  { key: 'sa-inbox',               title: 'Inbox',               roles: ['sa'],          Component: SaInboxCard },
  // Discipline Officer home (Phase 4) — 5 queue cards + 7 awareness cards
  { key: 'do-needs-action',       title: 'Needs action',                  roles: ['discipline_officer'], Component: DoNeedsActionCard },
  { key: 'do-stalled',            title: 'Stalled cases',                 roles: ['discipline_officer'], Component: DoStalledCard },
  { key: 'do-awaiting-ias',       title: 'Awaiting IAS filing',           roles: ['discipline_officer'], Component: DoAwaitingIasCard },
  { key: 'do-biometric-pending',  title: 'Biometric violations pending',  roles: ['discipline_officer'], Component: DoBiometricPendingCard },
  { key: 'do-recent-actions',     title: 'Actions recorded',              roles: ['discipline_officer'], Component: DoRecentActionsCard },
  { key: 'do-new-cases',          title: 'New cases',                     roles: ['discipline_officer'], span: 2, Component: DoNewCasesCard },
  { key: 'do-actioned-rate',      title: 'Actioned rate',                 roles: ['discipline_officer'], Component: DoActionedRateCard },
  { key: 'do-rtb-due',            title: 'Returning from suspension',     roles: ['discipline_officer'], Component: DoRtbDueCard },
  { key: 'do-top-detachments',    title: 'Discipline hotspots',           roles: ['discipline_officer'], Component: DoTopDetachmentsCard },
  { key: 'do-top-supervisors',    title: 'Top filers',                    roles: ['discipline_officer'], Component: DoTopSupervisorsCard },
  { key: 'do-by-source',          title: 'Cases by source',               roles: ['discipline_officer'], Component: DoBySourceCard },
  { key: 'do-recently-voided',    title: 'Recently voided',               roles: ['discipline_officer'], Component: DoRecentlyVoidedCard },
]
