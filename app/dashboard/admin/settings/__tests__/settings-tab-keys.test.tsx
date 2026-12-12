// SETTINGS_TAB_KEYS is what saveSettings is allowed to write for a tab. It is only correct if it
// lists exactly the fields SettingsForm renders for that tab, so render every form tab and compare
// — a field added to the form but not to the map (or the reverse) goes red here instead of being
// silently dropped (or blanked) on save.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SIGNATURE_SLOTS } from '@/lib/signatures/slots'
import type { SignatureFieldMap } from '../SignatureUploadField'
import type { TabId } from '../tabs'
import { SETTINGS_TAB_FIELD, SETTINGS_TAB_KEYS, type SettingsFormTab } from '../settings-tab-keys'

vi.mock('../actions', () => ({
  saveSettings: vi.fn(),
  saveUirSharingSettings: vi.fn(),
  saveCiSharingSettings: vi.fn(),
  saveInspectionSharingSettings: vi.fn(),
  saveDisciplineAutonudgeSettings: vi.fn(),
  saveSaPayrollSettings: vi.fn(),
  sendDisciplineNudgeTestEmail: vi.fn(),
  saveAiGrammarMode: vi.fn(),
  saveAiGrammarBudget: vi.fn(),
  releaseUnknownGrammarBatch: vi.fn(),
}))
vi.mock('../signature-actions', () => ({ uploadSignature: vi.fn(), removeSignature: vi.fn() }))
vi.mock('../impersonation-actions', () => ({ startImpersonation: vi.fn(), loadImpersonatableUsers: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => '/dashboard/admin/settings',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(), getEmployeeById: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import SettingsForm from '../SettingsForm'

const NO_SIGNATURE = { ref: '', previewDataUrl: null, isLegacy: false }
const signatures = Object.fromEntries(SIGNATURE_SLOTS.map((s) => [s, NO_SIGNATURE])) as SignatureFieldMap

function renderTab(tab: TabId) {
  return render(
    <SettingsForm
      defaultValues={{}}
      approverLabel="" approverSubLabel="" preparerLabel="" preparerSubLabel=""
      isSuperAdmin={false} impersonatableUsers={[]} impersonationConfigured={false}
      defaultTab={tab} missingCiRecipientsCount={0} canEdit
      uirSharingEnabled={false} uirSharingMinRole="sa"
      ciSharingEnabled={false} ciSharingMinRole="sa"
      inspectionSharingEnabled={false} inspectionSharingMinRole="sa"
      promotionOrderEditedAt={null} promotionOrderEditedBy={null}
      allowanceTiersEditedAt={null} allowanceTiersEditedBy={null}
      signatures={signatures} emailPaused={false} emailPauseUntil={null}
    />,
  )
}

afterEach(() => cleanup())

describe('SettingsForm ↔ SETTINGS_TAB_KEYS', () => {
  const tabs = Object.keys(SETTINGS_TAB_KEYS) as SettingsFormTab[]

  it.each(tabs)('the %s tab submits exactly the fields the server will write for it', (tab) => {
    const { container } = renderTab(tab)
    const form = container.querySelector('form')
    expect(form, 'the tab renders the settings form').not.toBeNull()

    const names = Array.from(form!.elements)
      .map((el) => (el as HTMLInputElement).name)
      .filter((n) => n && n !== SETTINGS_TAB_FIELD)
    expect([...new Set(names)].sort()).toEqual([...SETTINGS_TAB_KEYS[tab]].sort())
  })

  it.each(tabs)('the %s tab tells the server which tab it is', (tab) => {
    const { container } = renderTab(tab)
    const hidden = container.querySelector(`input[type="hidden"][name="${SETTINGS_TAB_FIELD}"]`) as HTMLInputElement | null
    expect(hidden?.value).toBe(tab)
  })

  // Failure caught: the email card rendered after SettingsForm in page.tsx, so it leaked under every tab.
  it('renders the email notifications card under Messaging only, not under another tab', () => {
    renderTab('notifications')
    expect(screen.getByText('Email notifications')).toBeTruthy()
    expect(screen.getByText('Active')).toBeTruthy()
    cleanup()
    for (const other of ['documents', 'link-sharing', 'assignment-order'] as TabId[]) {
      renderTab(other)
      expect(screen.queryByText('Email notifications'), other).toBeNull()
      cleanup()
    }
  })
})
