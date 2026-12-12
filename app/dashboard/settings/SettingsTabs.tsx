// app/dashboard/settings/SettingsTabs.tsx
'use client'

import NotificationsSection from './NotificationsSection'
import DisplaySection from './DisplaySection'
import KeyboardSection from './KeyboardSection'
import SettingsFocusRefresh from './SettingsFocusRefresh'
import SignOutCard from './SignOutCard'
import type { TableDensity } from '@/lib/settings/display-prefs'
import type { LandingOption } from '@/lib/settings/landing-options'
import type { NotificationKind } from '@/lib/guard-requests/types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'

type Section = 'notifications' | 'display' | 'keyboard'

const SECTIONS: readonly Section[] = ['notifications', 'display', 'keyboard']

// The tab IS the URL (?section=display|keyboard, otherwise Notifications), so
// the account menu's "Display settings" / "Notification settings" links and
// Back/Forward always land on the right tab, even while already on this page.
// The Sign out card sits under the tabpanel, so it shows on every tab.
// Writes are shallow: page.tsx deliberately does not read `section`
// (lint:shallow-params would then require a navigation).
export default function SettingsTabs({
  userId,
  viewingAs = false,
  notifications,
  display,
}: {
  userId: string
  /** Viewing as someone else (server-read from the impersonation cookie): the three sections that save show a notice and disable their Save. */
  viewingAs?: boolean
  notifications: {
    /** The optional kinds this login can receive (role audience, then per-kind narrowing); Settings lists only those. */
    kinds: NotificationKind[]
    initialPrefs: Record<string, boolean>
    initialChannelEmail: boolean
    initialPhoneNumber: string | null
    /** Owner / department manager: show the link to the org-wide rules page. */
    showOrgRulesLink: boolean
    /** The server could not read this login's stored choices: the section shows a Reload panel instead of switches that would all read ON. */
    prefsLoadFailed?: boolean
  }
  display: {
    initialLandingPath: string | null
    initialDensity: TableDensity
    landingOptions: LandingOption[]
    /** The server could not read this login's stored display choices or roles: the section shows a Reload panel instead of a form that would save defaults. */
    displayLoadFailed?: boolean
  }
}) {
  const { readParams, writeParams } = useUrlParams()
  const requested = readParams().get('section')
  const section: Section = SECTIONS.find((id) => id === requested) ?? 'notifications'
  const setSection = (id: Section) => writeParams((sp) => sp.set('section', id), { shallow: true })

  const tabs: { id: Section; label: string }[] = [
    { id: 'notifications', label: 'Notifications' },
    { id: 'display', label: 'Display' },
    { id: 'keyboard', label: 'Keyboard' },
  ]

  return (
    <div>
      {/* One page-level listener for every tab: re-reads the saved preferences when this tab comes back into view after a while. */}
      <SettingsFocusRefresh />
      <div role="tablist" aria-label="Settings sections" className="flex gap-1 border-b border-slate-200 mb-5">
        {tabs.map((t) => (
          <button
            key={t.id}
            id={`settings-tab-${t.id}`}
            role="tab"
            aria-selected={section === t.id}
            aria-controls={`settings-panel-${t.id}`}
            onClick={() => setSection(t.id)}
            className={`px-4 py-2 text-sm font-medium -mb-px border-b-2 ${TAP_ALWAYS} ${
              section === t.id
                ? 'border-blue-600 text-blue-700'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div
        role="tabpanel"
        id={`settings-panel-${section}`}
        aria-labelledby={`settings-tab-${section}`}
      >
        {section === 'notifications' ? (
          <NotificationsSection {...notifications} ownerId={userId} viewingAs={viewingAs} />
        ) : section === 'display' ? (
          <DisplaySection {...display} ownerId={userId} viewingAs={viewingAs} />
        ) : (
          <KeyboardSection viewingAs={viewingAs} />
        )}
      </div>

      <SignOutCard userId={userId} />
    </div>
  )
}
