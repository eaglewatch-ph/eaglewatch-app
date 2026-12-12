'use client'
import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { hasSuperAdminRole, activeRolesOf } from '@/lib/roles'

// Returns true once we've confirmed the signed-in user is the Super Admin.
// Used to relax client-side gating (e.g., GPS requirement on report forms)
// without changing server-side validation.
export function useIsSuperAdmin(): boolean {
  const [isSuper, setIsSuper] = useState(false)
  useEffect(() => {
    let cancelled = false
    const supabase = createClient()
    ;(async () => {
      const { data: userData } = await supabase.auth.getUser()
      const uid = userData.user?.id
      if (!uid) return
      const { data: profile } = await supabase
        .from('profiles')
        .select('roles, status')
        .eq('id', uid)
        .maybeSingle<{ roles: string[] | null; status: string }>()
      if (!cancelled) setIsSuper(hasSuperAdminRole(activeRolesOf(profile)))
    })()
    return () => { cancelled = true }
  }, [])
  return isSuper
}
