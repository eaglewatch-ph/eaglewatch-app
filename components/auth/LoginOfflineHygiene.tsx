'use client'

// components/auth/LoginOfflineHygiene.tsx
// The login page loading while signed out is the other point where a previous user's
// offline data can be tidied away (sign-out, expiry, a cleared cookie). Hygiene only:
// admission never depends on it (A0). Renders nothing.

import { useEffect } from 'react'
import { clearOfflineUserData } from '@/lib/offline/clear-user-data'
import { localSessionUser } from '@/lib/offline/local-session'

export default function LoginOfflineHygiene() {
  useEffect(() => {
    if (localSessionUser().kind === 'signed-out') void clearOfflineUserData()
  }, [])
  return null
}
