// The Security licence notices group in the Notifications settings tab: both inputs and the help text naming the Guard Guide fallback.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SIGNATURE_SLOTS } from '@/lib/signatures/slots'
import type { SignatureFieldMap } from '../SignatureUploadField'

vi.mock('../actions', () => ({
  saveSettings: vi.fn(), saveUirSharingSettings: vi.fn(), saveCiSharingSettings: vi.fn(), saveInspectionSharingSettings: vi.fn(),
  saveDisciplineAutonudgeSettings: vi.fn(), saveSaPayrollSettings: vi.fn(), sendDisciplineNudgeTestEmail: vi.fn(),
  saveAiGrammarMode: vi.fn(), saveAiGrammarBudget: vi.fn(), releaseUnknownGrammarBatch: vi.fn(),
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
import { DIRECTORY_TRAINING_OFFICER } from '@/lib/doc201/training-officer'

const NO_SIGNATURE = { ref: '', previewDataUrl: null, isLegacy: false }
const signatures = Object.fromEntries(SIGNATURE_SLOTS.map((s) => [s, NO_SIGNATURE])) as SignatureFieldMap
afterEach(cleanup)

describe('Security licence notices settings group', () => {
  it('renders both fields with the saved values and the help text', () => {
    const { container } = render(
      <SettingsForm
        defaultValues={{ doc201_training_officer_name: 'Ana Reyes', doc201_training_officer_phone: '0917 000 0000' }} // pii-ok: synthetic number
        approverLabel="" approverSubLabel="" preparerLabel="" preparerSubLabel=""
        isSuperAdmin={false} impersonatableUsers={[]} impersonationConfigured={false}
        defaultTab="notifications" missingCiRecipientsCount={0} canEdit
        uirSharingEnabled={false} uirSharingMinRole="sa" ciSharingEnabled={false} ciSharingMinRole="sa"
        inspectionSharingEnabled={false} inspectionSharingMinRole="sa"
        promotionOrderEditedAt={null} promotionOrderEditedBy={null} allowanceTiersEditedAt={null} allowanceTiersEditedBy={null}
        signatures={signatures} emailPaused={false} emailPauseUntil={null}
        {...({} as object)}
      />,
    )
    expect(screen.getByText('Security licence notices')).toBeTruthy()
    expect((container.querySelector('input[name="doc201_training_officer_name"]') as HTMLInputElement).value).toBe('Ana Reyes')
    // pii-ok: synthetic number for the field test
    expect((container.querySelector('input[name="doc201_training_officer_phone"]') as HTMLInputElement).value).toBe('0917 000 0000')
    expect(screen.getByText(`Shown in the security licence notices. Leave empty to use the Guard Guide contact (Training Officer, ${DIRECTORY_TRAINING_OFFICER.phone}).`)).toBeTruthy()
  })
})
