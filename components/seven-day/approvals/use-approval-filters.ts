'use client'

// The five URL-backed controls of 7th-Day Approvals. `sa`, `client`, `q` and `view` only filter what the page already has, so they are written
// shallow and held here; Back / Forward re-reads them. `month` is read by the server, so it navigates.
import { useCallback, useEffect, useOptimistic, useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import { readFilters, type ApprovalFilters } from './model'

export function useApprovalFilters(month: string) {
  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  const [filters, setFilters] = useState<ApprovalFilters>(() => readFilters(params))
  const [monthPending, startTransition] = useTransition()
  const [pickedMonth, setPickedMonth] = useOptimistic(month)

  useEffect(() => {
    const reread = () => setFilters(readFilters(new URLSearchParams(window.location.search)))
    window.addEventListener('popstate', reread)
    return () => window.removeEventListener('popstate', reread)
  }, [])

  const setFilter = useCallback((next: Partial<ApprovalFilters>) => {
    setFilters((f) => ({ ...f, ...next }))
    writeParams((p) => {
      for (const [key, value] of Object.entries(next)) {
        if (value && value !== 'for_approval') p.set(key, value)
        else p.delete(key)
      }
    }, { shallow: true })
  }, [writeParams])

  const pickMonth = useCallback((next: string) => {
    startTransition(() => {
      setPickedMonth(next)
      writeParams((p) => p.set('month', next), { push: true })
    })
  }, [writeParams, setPickedMonth])

  return { filters, setFilter, pickedMonth, pickMonth, monthPending }
}
