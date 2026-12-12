// Which app_settings keys each saveSettings tab owns.
//
// SettingsForm renders ONE <form> but only the ACTIVE tab's fields are mounted, so a submit
// carries just that tab's inputs. saveSettings used to upsert every key regardless, writing ''
// (and 'false' for a toggle) over every key of the tabs that were not on screen — one save from
// the DDO signatory tab blanked two SMS settings in production (2026-07-22). The form now
// submits which tab it is (SETTINGS_TAB_FIELD) and the server writes only that tab's keys.
//
// This map must list exactly the field names SettingsForm.tsx / DdoSignatoryPreview.tsx render
// inside each tab (__tests__/settings-tab-keys.test.tsx renders every tab and compares). It lives
// outside actions.ts because a 'use server' file may export only async functions.
//
// The six officer signature image keys (SIGNATURE_SETTING_SLOTS) are deliberately NOT here: a
// signature is edited only by uploadSignature / removeSignature (signature-actions.ts).
export const SETTINGS_TAB_KEYS = {
  notifications: [
    'sms_enabled',
    'sms_api_key',
    'sms_sender_name',
    'sms_seventh_day_recipient',
    'viber_enabled',
    'viber_bot_token',
    'viber_seventh_day_group_id',
    'critical_incident_always_emails',
    // Security licence notices: the training officer named in the notices (lib/doc201/training-officer-server.ts); empty = the Guard Guide contact
    'doc201_training_officer_name',
    'doc201_training_officer_phone',
  ],
  'assignment-order': [
    'assignment_order_approver_id',
    'assignment_order_approver_title',
    'assignment_order_preparer_id',
    'assignment_order_preparer_title',
    'assignment_order_soundoff_phone',
    'assignment_order_footer_text',
    // Duty Detail Order (DDO) — rendered by the Assignment Order tab (DdoSignatoryPreview + DDO section)
    'ddo_president_name',
    'ddo_president_title',
    'ddo_ops_manager_name',
    'ddo_ops_manager_title',
    'ddo_custodian_name',
    'ddo_custodian_title',
    'ddo_show_custodian_signature',
    'ddo_admin_officer_name',
    'ddo_admin_officer_title',
    'ddo_show_admin_officer_signature',
    'ddo_header_address',
    'ddo_header_license_no',
    'ddo_header_email',
    'ddo_due_day',
    'ddo_autogen_enabled',
    'ddo_autogen_day',
    'ddo_autogen_max_per_run',
    'ddo_email_paused',
    'ddo_reminder_day',
    'ddo_auto_email_enabled',
    'ddo_email_max_per_run',
    // Client proposal signature block (lib/website-leads/proposal-signatory-server.ts)
    'proposal_signatory_name',
    'proposal_signatory_title',
  ],
  'arrival-soundoff': [
    'arrival_default_grace_minutes',
    'arrival_default_reminder_minutes',
    'arrival_escalation_hours',
    'arrival_chronic_missed_threshold',
    'arrival_chronic_window_days',
  ],
} as const satisfies Record<string, readonly string[]>

export type SettingsFormTab = keyof typeof SETTINGS_TAB_KEYS

/** Name of the hidden input that tells saveSettings which tab the form was showing. */
export const SETTINGS_TAB_FIELD = '__settings_tab'

export function isSettingsFormTab(value: unknown): value is SettingsFormTab {
  return typeof value === 'string' && Object.hasOwn(SETTINGS_TAB_KEYS, value)
}

/** Every key saveSettings can write — derived, so it can never drift from the per-tab map. */
export const KNOWN_KEYS: readonly string[] = Object.values(SETTINGS_TAB_KEYS).flat()

// The shared <Toggle> is a valueless checkbox → submits 'on' when checked, nothing when
// unchecked. These are normalized to canonical 'true'/'false' so the form re-read and the
// crons' parsers stay consistent. sms_enabled / viber_enabled were missing until 2026-10-13:
// a ticked box saved 'on', lib/sms/send.ts only accepts 'true', so the box could never
// turn SMS on and re-rendered unticked.
export const BOOL_TOGGLE_KEYS: readonly string[] = [
  'sms_enabled',
  'viber_enabled',
  'ddo_autogen_enabled',
  'ddo_email_paused',
  'ddo_auto_email_enabled',
  'ddo_show_custodian_signature',
  'ddo_show_admin_officer_signature',
]
