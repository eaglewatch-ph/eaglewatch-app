'use client'

import { useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD, TAP_SELECT_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { emailLogReasonLabel } from '@/lib/notifications/email-log-display'

type KindOption = { value: string; label: string }

export default function EmailLogFilters({ kinds }: { kinds: KindOption[] }) {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const [pending, startTransition] = useTransition()
  const sourceParam = sp.get('source') ?? ''

  const [status, setStatus]       = useState(sp.get('status') ?? '')
  const [kind, setKind]           = useState(sp.get('kind') ?? '')
  const [reason, setReason]       = useState(sp.get('reason') ?? '')
  const [recipient, setRecipient] = useState(sp.get('recipient') ?? '')
  const [from, setFrom]           = useState(sp.get('from') ?? '')
  const [to, setTo]               = useState(sp.get('to') ?? '')

  function apply() {
    startTransition(() => writeParams((next) => {
      for (const k of [...next.keys()]) next.delete(k)   // snapshot keys first — do not mutate while iterating
      if (status)           next.set('status', status)
      if (sourceParam)      next.set('source', sourceParam)
      if (kind)             next.set('kind', kind)
      if (reason)           next.set('reason', reason)
      if (recipient.trim()) next.set('recipient', recipient.trim())
      if (from)             next.set('from', from)
      if (to)               next.set('to', to)
    }, { push: true }))
  }
  function clearAll() {
    setStatus(''); setKind(''); setReason(''); setRecipient(''); setFrom(''); setTo('')
    startTransition(() => writeParams((next) => {
      for (const k of [...next.keys()]) next.delete(k)
    }, { push: true }))
  }
  function clearSource() {
    startTransition(() => writeParams((next) => {
      next.delete('source')
    }, { push: true }))
  }

  return (
    <div className="flex flex-wrap items-end gap-2 bg-white border border-gray-200 rounded-lg p-3">
      <label className="flex flex-col gap-1 min-w-[140px]">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">Status</span>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className={cn(TAP_SELECT_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}>
          <option value="">Any status</option>
          <option value="sent">Sent</option>
          <option value="failed">Failed</option>
          <option value="suppressed">Suppressed</option>
        </select>
      </label>

      <label className="flex flex-col gap-1 min-w-[160px]">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">Reason</span>
        <select value={reason} onChange={(e) => setReason(e.target.value)} className={cn(TAP_SELECT_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}>
          <option value="">Any reason</option>
          <option value="throttled,fanout_cap,daily_reserve">Volume controls (all)</option>
          <option value="throttled">Throttled</option>
          <option value="fanout_cap">Fan-out capped</option>
          <option value="daily_reserve">Held — daily limit</option>
          <option value="paused">Paused</option>
          <option value="no_address">No address</option>
          <option value="given_up">{emailLogReasonLabel('given_up')}</option>
        </select>
      </label>

      <label className="flex flex-col gap-1 min-w-[200px]">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">Type</span>
        <select value={kind} onChange={(e) => setKind(e.target.value)} className={cn(TAP_SELECT_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}>
          <option value="">Any type</option>
          {kinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
        </select>
      </label>

      <label className="flex flex-col gap-1 flex-1 min-w-[200px]">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">Recipient</span>
        <input type="text" value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="email substring"
          className={cn(TAP_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}
          onKeyDown={(e) => { if (e.key === 'Enter') apply() }} />
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">From</span>
        <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={cn(TAP_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')} />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">To</span>
        <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={cn(TAP_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')} />
      </label>

      <div className="flex items-center gap-2">
        {sourceParam && (
          <span className="inline-flex items-center gap-1 rounded-full border border-gray-300 bg-gray-50 px-2 py-1 text-[11px] text-gray-600">
            Source: {sourceParam}
            <button type="button" onClick={clearSource} aria-label="Clear source filter" className={cn(TAP_ICON_MD, 'text-gray-400 hover:text-gray-700')}>✕</button>
          </span>
        )}
        <button type="button" onClick={apply} disabled={pending} className={cn(TAP_MD, 'px-4 py-1.5 rounded-md text-sm font-medium text-white bg-slate-800 hover:bg-slate-700 disabled:opacity-50')}>
          {pending ? 'Filtering…' : 'Filter'}
        </button>
        <button type="button" onClick={clearAll} disabled={pending} className={cn(TAP_MD, 'px-3 py-1.5 rounded-md text-sm text-gray-600 hover:bg-gray-100 disabled:opacity-50')}>Clear</button>
      </div>
    </div>
  )
}
