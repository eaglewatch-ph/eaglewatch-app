'use client'

// Preview and save of new orders, for the make page and the site page. The request key is made at the first Save of a page
// and kept until a save is answered, so pressing Save again never makes a second order. It is also dropped when the answer
// says that an earlier try saved other orders than these: what is pressed next is then a new save.

import { useEffect, useRef, useState } from 'react'
import { addDaysPHT } from '@/lib/datetime/pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { formatLongDate } from '@/lib/promotion-order/format-pure'
import { SHEET_LOAD_TEXT, type SaveOrdersResult } from '@/lib/promotion-order/server/results'
import { BLOCKING_READINESS, type DraftSet } from '@/lib/promotion-order/types'
import { actionFailureText } from '@/lib/ui/failure-text'
import { useRecordWrite } from '@/lib/ui/use-record-write'
import { makeUuid } from '@/lib/uuid'
import { previewPromotionOrders, savePromotionOrders } from '../actions'

export const SAVE_NO_ANSWER_TEXT = 'The save may have gone through. Press Save again; it will not make a second order.'
/** The most orders one save takes. */
const MAX_ORDERS = 25

type Saved = Extract<SaveOrdersResult, { ok: true }>['data']

interface Options {
  orders: { siteIds: string[] }[]
  orderDate: string
  /** Today in Manila, from the server. */
  today: string
  /** Changes when the server's facts about these detachments change: the sheet is then read again. */
  stamp: string
  onSaved: (saved: Saved) => void
}

export function useOrderSave({ orders, orderDate, today, stamp, onSaved }: Options) {
  const requestKey = useRef<string | null>(null)
  const latest = useRef(0)
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<{ key: string; drafts: DraftSet | null; error: string | null } | null>(null)
  const [saved, setSaved] = useState(false)
  const { write, pending, error, setError } = useRecordWrite()

  const maxDate = addDaysPHT(today, 31)
  // A half-typed year is not asked about.
  const askable = orders.length > 0 && orders.length <= MAX_ORDERS && /^20\d\d-\d\d-\d\d$/.test(orderDate) && orderDate <= maxDate
  const key = JSON.stringify([orders, orderDate, stamp, attempt])

  useEffect(() => {
    if (!askable || saved) return
    const mine = ++latest.current
    const [asked, date] = JSON.parse(key) as [Options['orders'], string]
    void (async () => {
      let result: Awaited<ReturnType<typeof previewPromotionOrders>>
      try {
        result = await previewPromotionOrders({ orders: asked, orderDate: date })
      } catch (e) {
        if ((e as { digest?: string } | null)?.digest?.startsWith('NEXT_REDIRECT')) throw e
        addBreadcrumbLazy('action.rejected', 'promotion-order:preview')
        if (mine === latest.current) setAnswer({ key, drafts: null, error: actionFailureText(e, SHEET_LOAD_TEXT) })
        return
      }
      if (mine !== latest.current) return
      setAnswer('error' in result ? { key, drafts: null, error: result.error } : { key, drafts: result.data, error: null })
    })()
  }, [key, askable, saved])

  const current = answer?.key === key
  const drafts = answer?.drafts ?? null
  const loading = askable && !saved && !current
  const minDate = (current ? drafts?.orders ?? [] : []).reduce<string | null>((min, o) => (o.minDate && (!min || o.minDate > min) ? o.minDate : min), null)
  const problem = orders.length > MAX_ORDERS ? `Make at most ${MAX_ORDERS} orders at a time.`
    : !orderDate ? 'Choose the order date.'
    : orderDate > maxDate ? 'The order date can be at most 31 days ahead.'
    : minDate && orderDate < minDate ? `Choose ${formatLongDate(minDate)} or later. There is already an order with that date.`
    : null
  const blocked = !!drafts?.orders.some((o) => o.readiness.some((item) => BLOCKING_READINESS.has(item.kind)))
  const canSave = askable && current && !!drafts && !problem && !blocked && !pending && !saved

  function save() {
    if (!canSave || !drafts) return
    requestKey.current ??= makeUuid()
    const sent = { requestKey: requestKey.current, orderDate, orders, fingerprint: drafts.fingerprint }
    write<Extract<SaveOrdersResult, { ok: true }>>(async () => {
      const result = await savePromotionOrders(sent)
      if (!('error' in result)) return result
      if (result.code === 'changed') {
        latest.current += 1
        setAnswer({ key, drafts: result.data, error: null })
      } else {
        if (result.code === 'saved_before') requestKey.current = null
        // What is on screen may be old.
        setAttempt((n) => n + 1)
      }
      return result
    }, (result) => {
      // A page that saved does not save again while it moves on.
      setSaved(true)
      onSaved(result.data)
    }, SAVE_NO_ANSWER_TEXT)
  }

  return {
    drafts,
    loading,
    loadError: current ? answer.error : null,
    reload: () => setAttempt((n) => n + 1),
    minDate,
    maxDate,
    problem,
    blocked: current && blocked,
    canSave,
    save,
    saving: pending || saved,
    error,
    clearError: () => setError(null),
  }
}

export type OrderSave = ReturnType<typeof useOrderSave>
