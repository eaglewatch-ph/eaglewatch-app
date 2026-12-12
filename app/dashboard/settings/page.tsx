// app/dashboard/settings/page.tsx
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyProfile } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { getDisplayPrefsRead, getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { landingOptionsForRoles } from '@/lib/settings/landing-options'
import { kindsForLogin, OWNER_DIGEST_KIND, ownerDigestViewerFields } from '@/lib/notifications/kind-audience'
import { notificationPrefsReadFailed } from '@/lib/settings/notification-prefs-read'
import { displayRoles } from '@/lib/nav/account-roles'
import { signInMethodLabel } from '@/lib/sign-in-method'
import { isImpersonatingStrict } from '@/lib/impersonation/is-impersonating'
import { cn } from '@/lib/utils'
import { FORM_PAGE } from '@/lib/ui/page-width'
import AccountHeaderCard from './AccountHeaderCard'
import SettingsTabs from './SettingsTabs'

export const metadata = { title: 'Account & settings' }

export default async function SettingsPage() {
  const supabase = await createClient()
  const sb: any = supabase
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // The notification-prefs row was awaited alone in front of a pair that the
  // shell has already resolved, so its round trip was a serial stage for no
  // reason. One wave. (The profile and admin-access reads are the shell's
  // per-request snapshots, so they cost nothing extra here.)
  const [npRead, displayRead, roles, profile, access, { data: ownerReg, error: ownerRegError }, { data: ownerRows, error: ownerRowsError }, viewingAs] = await Promise.all([
    sb
      .from('user_notification_preferences')
      .select('prefs, channel_email, phone_number')
      .eq('user_id', user.id)
      .maybeSingle(),
    getDisplayPrefsRead(),
    getCurrentUserRoles(),
    getMyProfile(),
    getAdminAccess(),
    sb.from('notification_registry').select('channels').eq('source', 'admin').eq('key', OWNER_DIGEST_KIND).maybeSingle(),
    // Owner-digest rows this login can still see (read as the user: v_notification_center is security_invoker). Same read as saveNotificationPrefs.
    sb.from('v_notification_center').select('id').eq('source', 'admin').eq('key', OWNER_DIGEST_KIND).eq('archived', false).limit(1),
    // A cookie read (cannot fail open): while viewing as someone else the saves are refused, so the tabs say so and disable them.
    isImpersonatingStrict(),
  ])
  // A failed prefs read must not look like "no row yet" (every switch would show ON and Save would reset each stored opt-out): the section shows an error panel instead.
  const np = npRead.data
  const prefsLoadFailed = notificationPrefsReadFailed(npRead)
  if (prefsLoadFailed) console.error('[settings] notification prefs: page read failed')
  // Same for the display prefs: the Display tab shows an error panel, not defaults that its Save would then write over the real values.
  // (Roles come from getMyProfile(), which cannot tell a failed read from a missing row; a roles-less form is harmless: the landing choice is
  // re-validated by a strict roles read at save time, and an unchanged field is not sent.)
  const displayLoadFailed = displayRead.readFailed
  // An unreadable registry or view read fails OPEN (ownerDigestViewerFields): an extra switch is harmless, a hidden one would block an opt-out.
  const ownerDigest = ownerDigestViewerFields({
    channels: ownerReg?.channels,
    registryUnreadable: Boolean(ownerRegError),
    visibleRows: ownerRows,
    rowsUnreadable: Boolean(ownerRowsError),
    storedPrefs: np?.prefs,
    prefsUnreadable: prefsLoadFailed,
  })

  // Same rule as canEditPause on the organisation rules page.
  const showOrgRulesLink = Boolean(access?.isSuperAdmin || access?.isDepartmentManager)

  return (
    <div className={cn(FORM_PAGE, 'py-4 md:py-6')}>
      <header className="mb-5">
        <h1 className="text-xl font-bold text-slate-900">Account &amp; settings</h1>
        <p className="text-sm text-slate-500">Who you are signed in as, and your personal notification, display and keyboard preferences.</p>
      </header>

      <AccountHeaderCard
        name={profile?.full_name ?? profile?.email ?? user.email ?? 'Account'}
        email={profile?.email ?? user.email}
        roles={displayRoles(roles)}
        signInMethod={signInMethodLabel(user.providers)}
      />

      {/* The tab follows ?section= on the client (SettingsTabs). Not read here
          on purpose: a server read would force every tab click to navigate. */}
      <SettingsTabs
        userId={user.id}
        viewingAs={viewingAs}
        notifications={{
          kinds: kindsForLogin({ roles, managerClassifications: profile?.manager_classifications ?? [], ...ownerDigest }),
          initialPrefs: (np?.prefs ?? {}) as Record<string, boolean>,
          initialChannelEmail: np?.channel_email ?? true,
          initialPhoneNumber: np?.phone_number ?? null,
          showOrgRulesLink,
          prefsLoadFailed,
        }}
        display={{
          initialLandingPath: displayRead.prefs.defaultLandingPath,
          initialDensity: displayRead.prefs.tableDensity,
          landingOptions: landingOptionsForRoles(roles),
          displayLoadFailed,
        }}
      />
    </div>
  )
}
