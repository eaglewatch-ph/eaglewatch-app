import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { suggestNameParts } from '@/lib/auth-link'
import ProfileSetupForm from './ProfileSetupForm'
import type { Profile } from '@/types/auth'

export const metadata = { title: 'Profile Setup' }


export default async function ProfileSetupPage({
  searchParams,
}: {
  searchParams: Promise<{ edit?: string | string[] }>
}) {
  const { edit } = await searchParams
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', user.id)
    .single<Profile>()

  // Already linked to an employee → straight to dashboard.
  if (profile?.status === 'active') redirect('/dashboard')

  // A deactivated account never sees the form (middleware sends it to /pending too: needsProfileSetup is false for it).
  if (profile?.status === 'inactive') redirect('/pending')

  // Already filled the setup form → wait for admin, unless a still-pending
  // person came here to correct their details (?edit=1; a deactivated account
  // never edits).
  const editing = edit === '1' && !!profile?.profile_form_submitted_at && profile?.status === 'pending'
  if (profile?.profile_form_submitted_at && !editing) redirect('/pending')

  // A fresh Google sign-in has no first/last name yet but profiles.full_name holds the Google name: suggest the parts as editable defaults.
  // Only when BOTH stored parts are empty, so stored names are never overwritten (editing always has them).
  const suggested = !profile?.first_name && !profile?.last_name ? suggestNameParts(profile?.full_name) : null

  return (
    <ProfileSetupForm
      userId={user.id}
      renderedStamp={profile?.profile_form_submitted_at ?? ''}
      email={user.email ?? ''}
      editing={editing}
      initial={{
        guard_code_input: profile?.guard_code_input ?? '',
        first_name:       suggested?.first ?? profile?.first_name ?? '',
        middle_name:      profile?.middle_name ?? '',
        last_name:        suggested?.last ?? profile?.last_name ?? '',
        suffix:           profile?.suffix ?? '',
        contact_number:   profile?.contact_number ?? '',
        // Read off select('*'): absent (false) until the column exists.
        office_staff:     profile?.office_staff_claim === true,
      }}
    />
  )
}
