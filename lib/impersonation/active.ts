// One getActiveImpersonation() read per request, shared by ImpersonationBanner
// and the sidebar's Account menu ("Viewing as X — Stop"). Kept out of the
// 'use server' file: only async functions may be exported from one, and the
// cached read must not itself become a callable action.
import 'server-only'
import { cache } from 'react'
import { getActiveImpersonation } from '@/app/dashboard/admin/settings/impersonation-actions'

export const getActiveImpersonationCached = cache(getActiveImpersonation)
