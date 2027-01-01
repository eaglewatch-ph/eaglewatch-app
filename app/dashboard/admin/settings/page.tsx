import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import SettingsForm from './SettingsForm'
import SettingsSectionTabs from './SettingsSectionTabs'
import { hasSuperAdminRole, activeRolesOf } from '@/lib/roles'
import { hasAdminClient } from '@/lib/supabase/admin'
import { loadImpersonatableUsers } from './impersonation-actions'
import { getEmployeeById } from '@/lib/employee-search'
import type { AppSetting } from '@/types/master-lists'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import { SETTINGS_IN_PAGE_TAB_IDS, type TabId } from './tabs'
import { UIR_SHARING_ENABLED_KEY, UIR_SHARING_MIN_ROLE_KEY } from '@/lib/uir/sharing-settings'
import { CI_SHARING_ENABLED_KEY, CI_SHARING_MIN_ROLE_KEY } from '@/lib/critical-incidents/sharing-settings'
import { INSPECTION_SHARING_ENABLED_KEY, INSPECTION_SHARING_MIN_ROLE_KEY } from '@/lib/inspections/sharing-settings'
import { apiKeyAccountLabels, apiKeyEnvFor, poolEnabled } from '@/lib/ai-grammar/keys'
import { getKeyPoolView, labelsWithSlotNames } from '@/lib/ai-grammar/key-pool'
import { getGrammarModes, getSeededSwitchKeys, getPilotTesters, getGrammarUsageThisMonth, getBudgetState, getUnknownBatchesSummary, getGrammarMetricsThisMonth, getGrammarSpendHistory, grammarConfigured } from '@/lib/ai-grammar/settings'
import type { AiGrammarSettingsData } from './AiGrammarTab'
import { getEmailPauseState } from '@/lib/notifications/email-pause'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import {
  SIGNATURE_SLOTS,
  SIGNATURE_SLOT_SETTING_KEYS,
  isLegacyPublicSignaturePath,
  lookupSignatureImage,
} from '@/lib/signatures/slots'
import { resolveSignatureMap } from '@/lib/signatures/resolve'
import type { SignatureFieldMap } from './SignatureUploadField'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { profileName } from '@/lib/profiles/profile-names'

export const metadata = { title: 'Admin Settings' }
// Sending an incident email from this page reads its files first: CI_EMAIL_ACTION_MAX_SECONDS (lib/critical-incidents).
export const maxDuration = 300


export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>
}) {
  await requireAdmin()
  const supabase = await createClient()

  const user = await getAuthUser()
  const { data: callerProfile } = user
    ? await supabase.from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
    : { data: null }
  const isSuperAdmin = hasSuperAdminRole(activeRolesOf(callerProfile))

  // Settings + impersonation list + CI-recipients gap count + RBAC access run in parallel.
  // The "Approved By" picker is now a server-search component
  // (lib/employee-search.ts), so we only need to resolve ONE employee —
  // the currently-selected approver — for the initial label. That happens
  // after we read the setting.
  const [
    { data: settingsRows },
    impersonatableUsers,
    { count: missingCiRecipientsCount },
    access,
    { data: lastSignatory },
    { data: lastTier },
    emailPause,
  ] = await Promise.all([
    supabase.from('app_settings').select('*'),
    isSuperAdmin ? loadImpersonatableUsers() : Promise.resolve([]),
    // The count filters on a contact column, read by the server after requireAdmin() above.
    (createAdminClient() as any)
      .from('detachments')
      .select('id', { count: 'exact', head: true })
      .in('status', ['operational', 'single_post'])
      .or('client_email_recipients.is.null,client_email_recipients.eq.{}'),
    getAdminAccess(),
    (supabase as any)
      .from('promotion_order_signatories')
      .select('updated_at, updated_by')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    (supabase as any)
      .from('allowance_tiers')
      .select('created_at, created_by')
      .is('effective_to', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    getEmailPauseState(),
  ])
  const emailPauseUntil = emailPause.until
    ? formatPhtDateTime(new Date(emailPause.until), 'medium')
    : null

  const settings = (settingsRows ?? []) as AppSetting[]
  const map = Object.fromEntries(settings.map((s) => [s.key, s.value]))
  const approverId = map.assignment_order_approver_id ?? ''
  const preparerId = map.assignment_order_preparer_id ?? ''
  // The six officer signature images live in a private bucket: resolve each to a data URL
  // here, on the server, so the browser never reads storage (it just shows the preview).
  const signatureRefs = SIGNATURE_SLOTS.map((slot) => ({
    slot,
    ref: (map[SIGNATURE_SLOT_SETTING_KEYS[slot]] ?? '').trim(),
  }))
  const [approver, preparer, signatureImages] = await Promise.all([
    approverId ? getEmployeeById(approverId) : Promise.resolve(null),
    preparerId ? getEmployeeById(preparerId) : Promise.resolve(null),
    resolveSignatureMap(signatureRefs),
  ])
  const signatures = Object.fromEntries(
    signatureRefs.map(({ slot, ref }) => [slot, {
      ref,
      previewDataUrl: lookupSignatureImage(signatureImages, slot, ref),
      isLegacy: isLegacyPublicSignaturePath(ref),
    }]),
  ) as SignatureFieldMap
  const approverLabel = approver?.full_name ?? ''
  const approverSubLabel = approver?.position ?? approver?.detachment_name ?? ''
  const preparerLabel = preparer?.full_name ?? ''
  const preparerSubLabel = preparer?.position ?? preparer?.detachment_name ?? ''

  // Document-card "last edited" metadata: resolve the two editor uuids in one lookup.
  const editorIds = [lastSignatory?.updated_by, lastTier?.created_by].filter(Boolean) as string[]
  const editorNames: Record<string, string> = {}
  if (editorIds.length > 0) {
    const { data: editors } = await (supabase as any)
      .from('profiles')
      .select('id, full_name, first_name, last_name')
      .in('id', editorIds)
    for (const e of (editors ?? []) as { id: string; full_name: string | null; first_name: string | null; last_name: string | null }[]) {
      editorNames[e.id] = profileName(e) ?? '—'
    }
  }
  const promotionOrderEditedAt = (lastSignatory?.updated_at as string | null) ?? null
  const promotionOrderEditedBy = lastSignatory?.updated_by ? (editorNames[lastSignatory.updated_by] ?? null) : null
  const allowanceTiersEditedAt = (lastTier?.created_at as string | null) ?? null
  const allowanceTiersEditedBy = lastTier?.created_by ? (editorNames[lastTier.created_by] ?? null) : null

  const params = await searchParams
  const requested = params.tab as TabId | undefined
  const defaultTab: TabId | undefined = requested && SETTINGS_IN_PAGE_TAB_IDS.includes(requested) ? requested : undefined

  // The AI-grammar reads are independent — run them together.
  // testerCandidates is derived from impersonatableUsers inside SettingsForm: the same list is not serialized to the browser twice.
  const aiGrammar: Omit<AiGrammarSettingsData, 'testerCandidates'> | undefined = isSuperAdmin
    ? await Promise.all([
        getSeededSwitchKeys(), getPilotTesters(), getGrammarModes(), getGrammarUsageThisMonth(), getBudgetState(), getUnknownBatchesSummary(), getGrammarMetricsThisMonth(), getGrammarSpendHistory(),
        poolEnabled() ? getKeyPoolView().catch(() => null) : Promise.resolve(null),
      ]).then(([seededKeys, pilotTesters, modes, usage, budget, unknownBatches, metrics, spendHistory, keyPool]) => ({
        seededKeys, pilotTesters, modes, usage, budget, unknownBatches, metrics, spendHistory, keyPool, poolMode: poolEnabled(), configured: grammarConfigured(), uirApiKeyEnv: apiKeyEnvFor('uir'), apiKeyAccounts: labelsWithSlotNames(apiKeyAccountLabels(), keyPool),
      }))
    : undefined

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6')}>
      <SettingsSectionTabs isSuperAdmin={isSuperAdmin} isDepartmentManager={!!access?.isDepartmentManager} />
      <p className="text-sm text-gray-500 mb-6">Configure messaging, documents, link sharing, and access control for the app.</p>
      <SettingsForm
        defaultValues={map}
        approverLabel={approverLabel}
        approverSubLabel={approverSubLabel}
        preparerLabel={preparerLabel}
        preparerSubLabel={preparerSubLabel}
        isSuperAdmin={isSuperAdmin}
        aiGrammar={aiGrammar}
        impersonatableUsers={impersonatableUsers}
        impersonationConfigured={hasAdminClient() && !!process.env.SUPABASE_JWT_SECRET}
        defaultTab={defaultTab}
        missingCiRecipientsCount={missingCiRecipientsCount ?? 0}
        canEdit={canEditSettings(access)}
        uirSharingEnabled={map[UIR_SHARING_ENABLED_KEY] !== 'false'}
        uirSharingMinRole={map[UIR_SHARING_MIN_ROLE_KEY] === 'admin' ? 'admin' : 'sa'}
        ciSharingEnabled={map[CI_SHARING_ENABLED_KEY] !== 'false'}
        ciSharingMinRole={map[CI_SHARING_MIN_ROLE_KEY] === 'admin' ? 'admin' : 'sa'}
        inspectionSharingEnabled={map[INSPECTION_SHARING_ENABLED_KEY] !== 'false'}
        inspectionSharingMinRole={map[INSPECTION_SHARING_MIN_ROLE_KEY] === 'admin' ? 'admin' : 'sa'}
        promotionOrderEditedAt={promotionOrderEditedAt}
        promotionOrderEditedBy={promotionOrderEditedBy}
        allowanceTiersEditedAt={allowanceTiersEditedAt}
        allowanceTiersEditedBy={allowanceTiersEditedBy}
        signatures={signatures}
        emailPaused={emailPause.paused}
        emailPauseUntil={emailPauseUntil}
      />
    </div>
  )
}
