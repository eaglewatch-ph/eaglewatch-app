'use client'

import { useActionState, useState, useEffect, useMemo } from 'react'
import { saveSettings } from './actions'
import SuperAdminTab from './SuperAdminTab'
import type { ImpersonatableUser } from './impersonation-actions'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { ALWAYS_NOTIFY_EMAIL as CI_ALWAYS_EMAIL_DEFAULT } from '@/lib/reports/incident-recipients'
import Link from 'next/link'
import { SETTINGS_IN_PAGE_TABS, type TabId } from './tabs'
import { SETTINGS_TAB_FIELD } from './settings-tab-keys'
import UirSharingSettingsForm from './UirSharingSettingsForm'
import CiSharingSettingsForm from './CiSharingSettingsForm'
import { dataCompletenessHref } from '@/lib/detachments/data-completeness-href'
import InspectionSharingSettingsForm from './InspectionSharingSettingsForm'
import DisciplineAutonudgeSettingsForm from './DisciplineAutonudgeSettingsForm'
import SaPayrollSettingsForm from './SaPayrollSettingsForm'
import DdoSignatoryPreview from './DdoSignatoryPreview'
import SignatureUploadField, { type SignatureFieldMap } from './SignatureUploadField'
import { formatLastEdited } from './last-edited'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { filterSettingsTabs } from './settings-search'
import AiGrammarTab, { type AiGrammarSettingsData } from './AiGrammarTab'
import AccessControlPanel from './admin-classifications/AccessControlPanel'
import { tabItemClass } from './tab-styles'
import DdoTestEmailButton from './DdoTestEmailButton'
import CiTestEmailButton from './CiTestEmailButton'
import EmailNotificationsCard from './EmailNotificationsCard'
import { cn } from '@/lib/utils'
import { parseGraceDaysSetting } from '@/lib/payroll/period-auto-close'
import { DIRECTORY_TRAINING_OFFICER } from '@/lib/doc201/training-officer'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

interface SettingsFormProps {
  aiGrammar?: Omit<AiGrammarSettingsData, 'testerCandidates'>
  defaultValues: Record<string, string>
  // Pre-resolved label for the currently-selected approver. The picker
  // does its own server-side search on every keystroke, so we don't
  // pre-load the full employee list.
  approverLabel: string
  approverSubLabel: string
  preparerLabel: string
  preparerSubLabel: string
  isSuperAdmin: boolean
  impersonatableUsers: ImpersonatableUser[]
  impersonationConfigured: boolean
  defaultTab?: TabId
  missingCiRecipientsCount: number
  canEdit: boolean
  uirSharingEnabled: boolean
  uirSharingMinRole: 'sa' | 'admin'
  ciSharingEnabled: boolean
  ciSharingMinRole: 'sa' | 'admin'
  inspectionSharingEnabled: boolean
  inspectionSharingMinRole: 'sa' | 'admin'
  promotionOrderEditedAt: string | null
  promotionOrderEditedBy: string | null
  allowanceTiersEditedAt: string | null
  allowanceTiersEditedBy: string | null
  // Officer signature images, resolved on the server (see page.tsx); edited by upload, not by form field.
  signatures: SignatureFieldMap
  // Email pause state, resolved on the server; drives the badge on the Messaging tab's email card.
  emailPaused: boolean
  emailPauseUntil: string | null
}

const inputCls = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
// Trap 1's corollary (see lib/ui/tap-target.ts): `inputCls` dresses both
// <input>/<textarea> AND the phone tab <select> below, and a <select> must
// NEVER take TAP_MD (WebKit ignores min-height on it). Split into a field
// variant and a select variant rather than putting either constant in the
// shared string.
const fieldCls = cn(inputCls, TAP_MD)
const selectCls = cn(inputCls, TAP_SELECT_MD)

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-6 space-y-4">
      <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">{title}</h2>
      {children}
    </div>
  )
}

// Not the shadcn `Toggle` — a hand-rolled 16px native checkbox row, five call
// sites below. It gets the same answer as every other call site in this sweep:
// the ROW is the 44px target. It is also the one shape that could not take a
// hit slop even if the spacing allowed it — an <input> is a replaced element
// and generates no `::before`, so the class would compile, emit CSS, and leave
// no hit area at all (tap-target.ts, slop trap 1).
function Toggle({ name, label, checked }: { name: string; label: string; checked: boolean }) {
  return (
    <label htmlFor={name} className={cn(TAP_MD, 'flex items-center gap-2')}>
      {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
      <input type="checkbox" id={name} name={name} defaultChecked={checked}
        className="h-4 w-4 rounded border-gray-300 text-blue-600" />
      <span className="text-sm font-medium text-gray-700">{label}</span>
    </label>
  )
}

export default function SettingsForm({
  defaultValues, approverLabel, approverSubLabel, preparerLabel, preparerSubLabel, isSuperAdmin, impersonatableUsers, impersonationConfigured, aiGrammar, defaultTab, missingCiRecipientsCount,
  canEdit, uirSharingEnabled, uirSharingMinRole, ciSharingEnabled, ciSharingMinRole, inspectionSharingEnabled, inspectionSharingMinRole,
  promotionOrderEditedAt, promotionOrderEditedBy, allowanceTiersEditedAt, allowanceTiersEditedBy,
  signatures, emailPaused, emailPauseUntil,
}: SettingsFormProps) {
  // The pilot-tester picker offers the same staff accounts as the view-as picker; derived here so the list crosses to the browser once.
  const aiGrammarData = useMemo<AiGrammarSettingsData | undefined>(
    () => aiGrammar && {
      ...aiGrammar,
      testerCandidates: impersonatableUsers.map((u) => ({ userId: u.userId, email: u.email, fullName: u.fullName, roles: u.roles })),
    },
    [aiGrammar, impersonatableUsers],
  )
  const tabs = SETTINGS_IN_PAGE_TABS.filter((t) => !t.superAdminOnly || isSuperAdmin)
  const initial: TabId = (defaultTab && tabs.some((t) => t.id === defaultTab))
    ? defaultTab
    : tabs[0].id
  const [tab, setTab] = useState<TabId>(initial)
  const [query, setQuery] = useState('')
  const matchedIds = filterSettingsTabs(query)
  const visibleTabs = tabs.filter((t) => matchedIds.includes(t.id))
  // When a query matches no tab, hide the strips + panels so only the search box
  // and "No settings match" message show — avoids an empty controlled <select>
  // and a stale panel bleeding through.
  const noMatch = query.trim() !== '' && visibleTabs.length === 0
  // If the active tab was filtered out, jump to the first match (keeps a panel visible).
  useEffect(() => {
    if (query.trim() && visibleTabs.length > 0 && !visibleTabs.some((t) => t.id === tab)) {
      setTab(visibleTabs[0].id)
    }
  }, [query, visibleTabs, tab])
  const [state, formAction, isPending] = useActionState(saveSettings, {})
  const dv = defaultValues

  return (
    <div>
      <div className="mb-4">
        <label htmlFor="settings-search" className="sr-only">Search settings</label>
        <input
          id="settings-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search settings…"
          className={fieldCls}
        />
        {query.trim() && visibleTabs.length === 0 && (
          <p className="mt-2 text-xs text-gray-500">No settings match &ldquo;{query}&rdquo;.</p>
        )}
      </div>
      {!noMatch && (
        <>
      {/* Phone: compact native select (md:hidden). Desktop: scroll-fade tab strip. */}
      <div className="md:hidden mb-4">
        <label htmlFor="settings-tab-select" className="sr-only">Settings section</label>
        <select
          id="settings-tab-select"
          value={tab}
          onChange={(e) => setTab(e.target.value as TabId)}
          className={selectCls}
        >
          {visibleTabs.map((t) => (
            <option key={t.id} value={t.id}>{t.label}</option>
          ))}
        </select>
      </div>
      <ScrollHintRow className="hidden md:block mb-6">
        <div role="tablist" className="flex border-b border-gray-200">
          {visibleTabs.map((t) => (
            // `TAP_MD` is INERT: this strip's ScrollHintRow wrapper is a static
            // `hidden md:block` and the phone gets the `md:hidden`
            // <select id="settings-tab-select"> above, so below `md` there is no
            // button to size and from `md` up it reverts. Merging through
            // tabItemClass() is the same shape SettingsSectionTabs.tsx already
            // uses. Constant rather than a desktop-only opt-out marker — that claim has
            // shipped FALSE twice (#1004, #1009); see RankedSection.tsx's
            // SortHeader. If this strip ever renders below `md`, it is 44px then.
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={cn(TAP_MD, tabItemClass(tab === t.id))}
            >
              {t.label}
            </button>
          ))}
        </div>
      </ScrollHintRow>

      {!canEdit && (
        <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          Read-only view. Only Super Admins and Department Managers can edit app settings.
        </div>
      )}

      {(tab === 'notifications' || tab === 'assignment-order' || tab === 'arrival-soundoff') && (
        <form action={formAction} className="space-y-6">
          {/* Only this tab's fields are mounted, so tell saveSettings which keys to write. */}
          <input type="hidden" name={SETTINGS_TAB_FIELD} value={tab} />
          <fieldset disabled={!canEdit} className="contents space-y-6">
            {tab === 'notifications' && (
              <>
                <Section title="SMS (Semaphore)">
                  {/* tap-ok: this is the LOCAL hand-rolled Toggle defined above (not shadcn's) — its own wrapping <label> already carries TAP_MD */}
                  <Toggle name="sms_enabled" label="Enable SMS notifications" checked={dv.sms_enabled === 'true'} />
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">API Key</label>
                    <input type="text" name="sms_api_key" defaultValue={dv.sms_api_key ?? ''} className={fieldCls}
                      placeholder="Semaphore API key" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Sender Name</label>
                    <input type="text" name="sms_sender_name" defaultValue={dv.sms_sender_name ?? 'EAGLEWATCH'}
                      className={fieldCls} placeholder="e.g. EAGLEWATCH" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">7th Day Duty SMS Recipient</label>
                    <input type="text" name="sms_seventh_day_recipient"
                      defaultValue={dv.sms_seventh_day_recipient ?? ''} className={fieldCls}
                      placeholder="09XXXXXXXXX" />
                  </div>
                </Section>

                <Section title="Viber">
                  {/* tap-ok: this is the LOCAL hand-rolled Toggle defined above (not shadcn's) — its own wrapping <label> already carries TAP_MD */}
                  <Toggle name="viber_enabled" label="Enable Viber notifications" checked={dv.viber_enabled === 'true'} />
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Bot Token</label>
                    <input type="text" name="viber_bot_token" defaultValue={dv.viber_bot_token ?? ''}
                      className={fieldCls} placeholder="Viber bot token" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">7th Day Duty Group ID</label>
                    <input type="text" name="viber_seventh_day_group_id"
                      defaultValue={dv.viber_seventh_day_group_id ?? ''} className={fieldCls}
                      placeholder="Viber group/channel ID" />
                  </div>
                </Section>

                <Section title="Critical Incident Email">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Always-notify recipients (To)</label>
                    <input type="text" name="critical_incident_always_emails"
                      defaultValue={dv.critical_incident_always_emails ?? CI_ALWAYS_EMAIL_DEFAULT}
                      className={fieldCls} placeholder="eaglewatch9002@eaglewatch.ph" />
                    <p className="text-xs text-gray-500 mt-1">
                      Added to <strong>To</strong> on every Critical Incident email, in addition to the reporting SA. Separate multiple with commas; leave blank to disable.
                    </p>
                    <p className="mt-3 text-xs font-medium text-gray-600">Send a test (uses the most recent incident + the real recipient rules). Bypasses the email pause switch.</p>
                    <CiTestEmailButton disabled={!canEdit} />
                  </div>
                  {missingCiRecipientsCount > 0 && (
                    <Link
                      href={dataCompletenessHref('client_email_recipients')}
                      className={cn(TAP_MD, 'block mt-3 text-sm text-rose-700 underline')}>
                      ⚠ {missingCiRecipientsCount} active site{missingCiRecipientsCount > 1 ? 's' : ''} won&apos;t reach their client on incidents — review →
                    </Link>
                  )}
                </Section>
                <Section title="Security licence notices">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Training officer name</label>
                    <input type="text" name="doc201_training_officer_name" maxLength={80}
                      defaultValue={dv.doc201_training_officer_name ?? ''} className={fieldCls} placeholder="Ana Reyes" />
                  </div>
                  <div className="mt-3">
                    <label className="block text-sm font-medium text-gray-700 mb-1">Training officer phone</label>
                    <input type="text" name="doc201_training_officer_phone" maxLength={20} inputMode="tel"
                      defaultValue={dv.doc201_training_officer_phone ?? ''} className={fieldCls} placeholder="0900 000 0000" /> {/* pii-ok: placeholder pattern, not a real number */}
                    <p className="text-xs text-gray-500 mt-1">
                      Shown in the security licence notices. Leave empty to use the Guard Guide contact (Training Officer, {DIRECTORY_TRAINING_OFFICER.phone}).
                    </p>
                  </div>
                </Section>
              </>
            )}

            {tab === 'assignment-order' && (
              <>
              <Section title="Assignment Order">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Prepared By</label>
                  <EmployeePicker
                    name="assignment_order_preparer_id"
                    defaultValue={dv.assignment_order_preparer_id ?? ''}
                    defaultLabel={preparerLabel}
                    defaultSubLabel={preparerSubLabel}
                    placeholder="Search by name or guard code…"
                  />
                  <p className="text-xs text-gray-500 mt-1">The employee whose name appears on the &quot;Prepared By&quot; signature line of every printed Assignment Order. Leave blank to instead show whichever admin created each order.</p>
                  <div className="grid grid-cols-2 gap-3 mt-2">
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1">Prepared-By Title</label>
                      <input type="text" name="assignment_order_preparer_title"
                        defaultValue={dv.assignment_order_preparer_title ?? ''} className={fieldCls}
                        placeholder="Deployment Manager" />
                    </div>
                    <SignatureUploadField slot="ao-preparer" label="Prepared-By signature" value={signatures['ao-preparer']} />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Approved By</label>
                  <EmployeePicker
                    name="assignment_order_approver_id"
                    defaultValue={dv.assignment_order_approver_id ?? ''}
                    defaultLabel={approverLabel}
                    defaultSubLabel={approverSubLabel}
                    placeholder="Search by name or guard code…"
                  />
                  <p className="text-xs text-gray-500 mt-1">The employee whose name appears on the &quot;Approved By&quot; signature line of every printed Assignment Order.</p>
                  <div className="grid grid-cols-2 gap-3 mt-2">
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1">Approved-By Title</label>
                      <input type="text" name="assignment_order_approver_title"
                        defaultValue={dv.assignment_order_approver_title ?? ''} className={fieldCls}
                        placeholder="Deployment Manager" />
                    </div>
                    <SignatureUploadField slot="ao-approver" label="Approved-By signature" value={signatures['ao-approver']} />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Sound-off SMS Phone</label>
                  <input type="text" name="assignment_order_soundoff_phone"
                    defaultValue={dv.assignment_order_soundoff_phone ?? ''} className={fieldCls}
                    placeholder="0900-000-0000" />
                  <p className="text-xs text-gray-500 mt-1">Shown in the &quot;Important Reminder&quot; block so guards know where to text on arrival.</p>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Footer Contacts</label>
                  <textarea name="assignment_order_footer_text"
                    defaultValue={dv.assignment_order_footer_text ?? ''}
                    rows={6}
                    className={cn(fieldCls, 'font-mono')}
                    placeholder={`Payroll/Payslip: Ana 0900 000 0001\nSSS, Philhealth, Pag-ibig/Cash Advance: Ben 0900 000 0002\nBack Pay/Incentives: Carla 0900 000 0003\nMaterials/Paraphernalia: Dino 0900 000 0004\nYou may also call 3703962`} />
                  <p className="text-xs text-gray-500 mt-1">Rendered verbatim in the PDF footer (line breaks preserved).</p>
                </div>
              </Section>

              <Section title="Duty Detail Order (DDO)">
                <p className="text-xs text-gray-500 -mt-1">
                  Printed as page 2 of every Assignment Order and as the detachment-wide DDO. Four
                  signatories: President + Operations Manager (primary), Firearms Custodian + Admin
                  Officer (additional). Update here if staff changes.
                </p>
                <DdoSignatoryPreview dv={dv} inputCls={inputCls} signatures={signatures} />
                <div className="mt-3">
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    Filing grace cutoff (day of month)
                  </label>
                  <input
                    type="number"
                    name="ddo_due_day"
                    min={1}
                    max={31}
                    step={1}
                    defaultValue={dv.ddo_due_day ?? '7'}
                    className={cn(fieldCls, 'max-w-[120px]')}
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    On/before this day, sites missing this month&apos;s DDO show as &quot;Due&quot;; after it, &quot;Overdue&quot;.
                  </p>
                </div>
                <div className="mt-3">
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    Second-reminder day of month (0 = off)
                  </label>
                  <input
                    type="number"
                    name="ddo_reminder_day"
                    min={0}
                    max={31}
                    step={1}
                    defaultValue={dv.ddo_reminder_day ?? '0'}
                    className={cn(fieldCls, 'max-w-[120px]')}
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    Optional follow-up overdue digest on this day for sites still missing a
                    DDO. Set 0 to disable. Default: off.
                  </p>
                </div>
                <div className="mt-4 border-t border-gray-100 pt-3">
                  {/* tap-ok: this is the LOCAL hand-rolled Toggle defined above (not shadcn's) — its own wrapping <label> already carries TAP_MD */}
                  <Toggle
                    name="ddo_autogen_enabled"
                    checked={dv.ddo_autogen_enabled === 'true'}
                    label="Auto-generate DDOs each month"
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    When on, the system files this month&apos;s Duty Detail Order for every active site that&apos;s missing one, on the day below. Default: off.
                  </p>
                  <div className="mt-3">
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Auto-generate on day of month
                    </label>
                    <input
                      type="number"
                      name="ddo_autogen_day"
                      min={1}
                      max={31}
                      step={1}
                      defaultValue={dv.ddo_autogen_day ?? '1'}
                      className={cn(fieldCls, 'max-w-[120px]')}
                    />
                    <p className="text-xs text-gray-500 mt-1">
                      The cutoff-day overdue digest still sends regardless of this setting.
                    </p>
                  </div>
                  <div className="mt-3">
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Auto-generate max per run
                    </label>
                    <input
                      type="number"
                      name="ddo_autogen_max_per_run"
                      min={1}
                      max={1000}
                      step={1}
                      defaultValue={dv.ddo_autogen_max_per_run ?? '150'}
                      className={cn(fieldCls, 'max-w-[120px]')}
                    />
                    <p className="text-xs text-gray-500 mt-1">
                      How many missing sites the cron files per run. With the 6-hour
                      cadence, large fleets drain across the day. Default: 150.
                    </p>
                  </div>
                </div>
                <div className="mt-4 border-t border-gray-100 pt-3">
                  {/* tap-ok: this is the LOCAL hand-rolled Toggle defined above (not shadcn's) — its own wrapping <label> already carries TAP_MD */}
                  <Toggle
                    name="ddo_email_paused"
                    checked={dv.ddo_email_paused === 'true'}
                    label="Pause all DDO emails"
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    When on, the app sends no DDO emails — outward PDF emails to detachments
                    and the overdue-digest email copy are held. In-app admin alerts still
                    appear. Default: off.
                  </p>
                  <p className="mt-3 text-xs font-medium text-gray-600">Send a delivery test (uses the most recent current DDO, or a sample). Bypasses all pause switches.</p>
                  <DdoTestEmailButton disabled={!canEdit} />
                </div>
                <div className="mt-4 border-t border-gray-100 pt-3">
                  {/* tap-ok: this is the LOCAL hand-rolled Toggle defined above (not shadcn's) — its own wrapping <label> already carries TAP_MD */}
                  <Toggle
                    name="ddo_auto_email_enabled"
                    checked={dv.ddo_auto_email_enabled === 'true'}
                    label="Auto-email DDOs to clients on a per-client schedule"
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    Master switch. When on, each client&apos;s current DDO is generated (if
                    missing) and emailed automatically on that client&apos;s configured day
                    (set per client / per site in the masterlist). The global pause above always
                    wins. Default: off.
                  </p>
                  <div className="mt-3">
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Auto-email max per run
                    </label>
                    <input
                      type="number"
                      name="ddo_email_max_per_run"
                      min={1}
                      max={1000}
                      step={1}
                      defaultValue={dv.ddo_email_max_per_run ?? '150'}
                      className={cn(fieldCls, 'max-w-[120px]')}
                    />
                    <p className="text-xs text-gray-500 mt-1">
                      How many sites the cron generates + emails per run. With the 6-hour
                      cadence, large clients drain across the day. Default: 150.
                    </p>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Agency address (letterhead)</label>
                  <input type="text" name="ddo_header_address"
                    defaultValue={dv.ddo_header_address ?? ''} className={fieldCls} placeholder="Unit / Street, City" />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">SOSIA / LTO License No.</label>
                    <input type="text" name="ddo_header_license_no"
                      defaultValue={dv.ddo_header_license_no ?? ''} className={fieldCls} />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Agency email</label>
                    <input type="text" name="ddo_header_email"
                      defaultValue={dv.ddo_header_email ?? 'eaglewatch9002@eaglewatch.ph'} className={fieldCls} />
                  </div>
                </div>
              </Section>

              <Section title="Client proposal signatory">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="proposal_signatory_name" className="block text-sm font-medium text-gray-700 mb-1">Proposal signatory — Name</label>
                    <input type="text" id="proposal_signatory_name" name="proposal_signatory_name"
                      defaultValue={dv.proposal_signatory_name ?? ''} className={fieldCls} />
                  </div>
                  <div>
                    <label htmlFor="proposal_signatory_title" className="block text-sm font-medium text-gray-700 mb-1">Proposal signatory — Title</label>
                    <input type="text" id="proposal_signatory_title" name="proposal_signatory_title"
                      defaultValue={dv.proposal_signatory_title ?? ''} className={fieldCls} />
                  </div>
                </div>
                <p className="text-xs text-gray-500 -mt-2">
                  Who signs the proposal letters and cover emails sent to prospective clients.
                  Blank name = the Operations Manager&apos;s name from the Duty Detail Order signatories;
                  blank title = the default title.
                </p>
              </Section>
              </>
            )}

            {tab === 'arrival-soundoff' && (
              <Section title="Arrival Sound-off">
                <p className="text-xs text-gray-500 -mt-2">
                  Company-wide defaults. A detachment can override these on its Timekeeping & DAR tab.
                </p>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Escalation delay (hours)</label>
                  <input type="number" min={1} max={72} name="arrival_escalation_hours"
                    defaultValue={dv.arrival_escalation_hours ?? ''} className={fieldCls} placeholder="2" />
                  <p className="text-xs text-gray-500 mt-1">How long a guard stays overdue before the deployment desk gets a second &quot;still overdue — escalated&quot; alert. Default 2.</p>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Default grace (minutes)</label>
                  <input type="number" min={0} max={1440} name="arrival_default_grace_minutes"
                    defaultValue={dv.arrival_default_grace_minutes ?? ''} className={fieldCls} placeholder="120" />
                  <p className="text-xs text-gray-500 mt-1">Minutes after a guard&apos;s shift start before their arrival is flagged overdue. Default 120 (2h).</p>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Default reminder (minutes)</label>
                  <input type="number" min={0} max={240} name="arrival_default_reminder_minutes"
                    defaultValue={dv.arrival_default_reminder_minutes ?? ''} className={fieldCls} placeholder="30" />
                  <p className="text-xs text-gray-500 mt-1">Minutes before the deadline to nudge the guard to confirm arrival. Default 30.</p>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Chronic missed threshold</label>
                  <input type="number" min={1} max={30} name="arrival_chronic_missed_threshold"
                    defaultValue={dv.arrival_chronic_missed_threshold ?? ''} className={fieldCls} placeholder="3" />
                  <p className="text-xs text-gray-500 mt-1">How many MISSED arrivals (within the window below) before a guard surfaces as a chronic offender eligible for discipline escalation. Default 3.</p>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Chronic window (days)</label>
                  <input type="number" min={7} max={120} name="arrival_chronic_window_days"
                    defaultValue={dv.arrival_chronic_window_days ?? ''} className={fieldCls} placeholder="30" />
                  <p className="text-xs text-gray-500 mt-1">Rolling look-back window for counting missed arrivals toward the chronic threshold. Default 30.</p>
                </div>
              </Section>
            )}

            {state?.error && <p className="text-sm text-red-600">{state.error}</p>}
            {state?.success && <p className="text-sm text-green-600">Settings saved.</p>}
            <button type="submit" disabled={isPending || !canEdit}
              className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}>
              {isPending ? 'Saving…' : 'Save Settings'}
            </button>
          </fieldset>
        </form>
      )}

      {tab === 'notifications' && <EmailNotificationsCard paused={emailPaused} pauseUntil={emailPauseUntil} />}

      {tab === 'documents' && (
        <section className="space-y-2">
          <Link href="/dashboard/admin/settings/promotion-order"
                className={cn(TAP_MD, 'block bg-white border border-gray-200 rounded-lg px-4 py-3 hover:bg-gray-50')}>
            <div className="text-sm font-semibold text-gray-900">Promotion Order Signatories</div>
            <div className="text-xs text-gray-500 mt-0.5">Signatories printed on the Promotion Order PDF.</div>
            <div className="text-[11px] text-gray-400 mt-1">{formatLastEdited(promotionOrderEditedAt, promotionOrderEditedBy)}</div>
          </Link>
          <Link href="/dashboard/admin/settings/allowance-tiers"
                className={cn(TAP_MD, 'block bg-white border border-gray-200 rounded-lg px-4 py-3 hover:bg-gray-50')}>
            <div className="text-sm font-semibold text-gray-900">Allowance Tiers</div>
            <div className="text-xs text-gray-500 mt-0.5">Global tier schedule used by Standard allowance computation.</div>
            <div className="text-[11px] text-gray-400 mt-1">{formatLastEdited(allowanceTiersEditedAt, allowanceTiersEditedBy)}</div>
          </Link>
          <Link href="/dashboard/admin/settings/uir-stats-targets"
                className={cn(TAP_MD, 'block bg-white border border-gray-200 rounded-lg px-4 py-3 hover:bg-gray-50')}>
            <div className="text-sm font-semibold text-gray-900">UIR Statistics Targets</div>
            <div className="text-xs text-gray-500 mt-0.5">Service levels the UIR Statistics page measures against.</div>
          </Link>
          <Link href="/dashboard/admin/settings/ci-stats-targets"
                className={cn(TAP_MD, 'block bg-white border border-gray-200 rounded-lg px-4 py-3 hover:bg-gray-50')}>
            <div className="text-sm font-semibold text-gray-900">Critical Incident Statistics Targets</div>
            <div className="text-xs text-gray-500 mt-0.5">Service levels the Critical Incident Statistics page measures against.</div>
          </Link>
        </section>
      )}

      {tab === 'link-sharing' && (
        <div className="space-y-8">
          <UirSharingSettingsForm initialEnabled={uirSharingEnabled} initialMinRole={uirSharingMinRole} canEdit={canEdit} />
          <CiSharingSettingsForm initialEnabled={ciSharingEnabled} initialMinRole={ciSharingMinRole} canEdit={canEdit} />
          <InspectionSharingSettingsForm initialEnabled={inspectionSharingEnabled} initialMinRole={inspectionSharingMinRole} canEdit={canEdit} />
        </div>
      )}

      {tab === 'discipline' && (
        <DisciplineAutonudgeSettingsForm
          initialEnabled={dv.discipline_autonudge_enabled === 'true'}
          initialAutonudgeDays={dv.discipline_autonudge_days ?? '3'}
          initialEscalationDays={dv.discipline_escalation_days ?? '3'}
          canEdit={canEdit}
        />
      )}

      {tab === 'sa-payroll' && (
        <SaPayrollSettingsForm
          initialRegularDutyHours={dv.sa_payroll_regular_duty_hours ?? '12'}
          initialPointEventCreditMins={dv.sa_payroll_point_event_credit_mins ?? '60'}
          initialIdleMinGapMins={dv.sa_payroll_idle_min_gap_mins ?? '0'}
          initialOpenDutyNudgeHours={dv.sa_payroll_open_duty_nudge_hours ?? '14'}
          initialIdleAnomalyPct={dv.sa_payroll_idle_anomaly_pct ?? '60'}
          initialPeriodCloseGraceDays={String(parseGraceDaysSetting(dv.payroll_period_auto_close_grace_days))}
          canEdit={canEdit}
        />
      )}

      {tab === 'access-control' && <AccessControlPanel />}

      {tab === 'ai-grammar' && aiGrammarData && <AiGrammarTab data={aiGrammarData} />}

      {tab === 'super-admin' && (
        <SuperAdminTab users={impersonatableUsers} configured={impersonationConfigured} />
      )}
        </>
      )}
    </div>
  )
}
