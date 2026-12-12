import 'server-only'
import { cache } from 'react'
import { phtDateOf } from '@/lib/datetime/pht'

// ONE clock instant per server render. React cache() is request-scoped in
// Server Components, so every section of one render — layout, page, and
// Suspense boundaries that stream in later — sees the same `now`. Without
// this, a page whose sections each call todayPHT() / Date.now() can straddle
// PHT midnight and show two different "todays" (or a layout whose
// TodayProvider disagrees with the page under it).
//
// Outside a React render (route handlers, server actions, crons) cache() does
// not memoize and this is just Date.now() — which is fine, those are
// single-shot. Enforced for server page.tsx / layout.tsx files by
// `npm run lint:request-now` (scripts/check-request-now.mjs).
export const getRequestNow = cache((): number => Date.now())

/** PHT calendar date (YYYY-MM-DD) of this request's instant. */
export const getRequestTodayPHT = cache((): string => phtDateOf(new Date(getRequestNow()).toISOString()))
