// Single source of truth for the App Settings in-page tabs (id + label).
// Imported by page.tsx (to build the ?tab= deep-link allow-list) and by
// SettingsForm.tsx (to render the tab strip) so the two cannot drift.
//
// Internal ids are STABLE — `super-admin` is targeted by the impersonation
// redirect (impersonation-actions.ts) and `notifications` by historical
// deep-links. Only the labels changed (Messaging / Preview).

export type SettingsInPageTab = {
  id:
    | 'notifications'
    | 'assignment-order'
    | 'documents'
    | 'arrival-soundoff'
    | 'discipline'
    | 'sa-payroll'
    | 'link-sharing'
    | 'access-control'
    | 'super-admin'
    | 'ai-grammar'
  label: string
  /** Preview (impersonation) is Super-Admin-only. */
  superAdminOnly?: boolean
}

export const SETTINGS_IN_PAGE_TABS: SettingsInPageTab[] = [
  { id: 'notifications',    label: 'Messaging' },
  { id: 'assignment-order', label: 'Assignment Order' },
  { id: 'documents',        label: 'Documents' },
  { id: 'arrival-soundoff', label: 'Arrival Sound-off' },
  { id: 'discipline',       label: 'Discipline' },
  { id: 'sa-payroll',       label: 'SA Payroll' },
  { id: 'link-sharing',     label: 'Link Sharing' },
  { id: 'access-control',   label: 'Access Control' },
  { id: 'super-admin',      label: 'Preview', superAdminOnly: true },
  { id: 'ai-grammar',       label: 'AI Grammar', superAdminOnly: true },
]

export type TabId = SettingsInPageTab['id']

export const SETTINGS_IN_PAGE_TAB_IDS: TabId[] = SETTINGS_IN_PAGE_TABS.map((t) => t.id)
