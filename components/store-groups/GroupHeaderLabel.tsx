'use client'

import { useCallback, useEffect, useRef, useState, useTransition } from 'react'
import { Pencil } from 'lucide-react'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { setStoreGroupName, setStoreGroupReliever } from '@/lib/store-groups/actions'
import { GROUP_NAME_MAX } from '@/lib/store-groups/label'
import { ACTION_FAILED_MESSAGE, rethrowIfRedirect } from './action-failure'
import { useWriteWins } from './useWriteWins'
import type { GroupRef } from '@/lib/store-groups/types'

type Props = {
  group: GroupRef
  /** canEditGroups from the page (spec §7.1). Portalled UI escapes a disabled fieldset,
   *  so this prop — not the fieldset — is what hides the editor. */
  canEdit: boolean
  variant: 'desktop' | 'mobile'
  /** 'dark' = white text on a blue group bar; 'light' = dark text on a grey or white row (Manpower's group bar, the slim hidden-group row). */
  tone?: 'dark' | 'light'
}

export default function GroupHeaderLabel({ group, canEdit, variant, tone = 'dark' }: Props) {
  const safeRefresh = useSafeRefresh()
  // A refresh asked for by an earlier write must never repaint over a later one (#1601): see useWriteWins.
  const refresh = useCallback(() => { void safeRefresh() }, [safeRefresh])
  const [name, setName] = useWriteWins<string | null>(group.name, group.storeGroup, group, refresh)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(group.name ?? '')
  // Local baseline for the reliever, like `name`: what was last saved here, not the (possibly stale) prop.
  const [reliever, setReliever] = useWriteWins<string | null>(group.relieverId, group.storeGroup, group, refresh)
  const [relDraft, setRelDraft] = useState(group.relieverId ?? '')   // '' = first branch by name
  const [error, setError] = useState<string | null>(null)
  // `pending` tracks OUR write only. It used to be useTransition().isPending, but a refresh
  // started inside that transition is entangled with it, so the editor stayed disabled until the
  // refreshed page painted and a quick Clear/Save after Save was swallowed by a disabled button.
  // The transition itself stays: a rethrown redirect must reach the error boundary through it.
  const [pending, setPending] = useState(false)
  const [, startTransition] = useTransition()
  const inFlight = useRef(false)   // synchronous double-submit guard (state lags a tick)
  const pencilRef = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)

  // Desktop: hand focus back to the pencil once the inline editor closes (Save, Cancel or Escape).
  // The mobile Sheet restores focus itself.
  useEffect(() => {
    if (wasEditing.current && !editing && variant === 'desktop') pencilRef.current?.focus()
    wasEditing.current = editing
  }, [editing, variant])

  // A server refresh is the source of truth once it lands, unless it predates our newest write (useWriteWins).

  const label = `Group ${group.storeGroup}`
  const light = tone === 'light'
  const text = light ? 'text-foreground' : 'text-white'
  const caps = light ? '' : ' uppercase tracking-widest'
  const field = light ? 'border-input bg-card text-foreground' : 'border-gray-300 bg-white text-gray-900'

  const begin = () => { setDraft(name ?? ''); setRelDraft(reliever ?? ''); setError(null); setEditing(true) }
  const cancel = () => { setEditing(false); setError(null) }
  // Sends only what changed: the name, the reliever branch (extra E4), or both.
  const save = (value: string, rel: string = relDraft) => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError(null)
    startTransition(async () => {
      let changed = false
      try {
        if (value.trim() !== (name ?? '')) {
          const res = await setStoreGroupName({ anchorId: group.anchorId, seenMembers: group.memberIds, name: value })
          if ('error' in res) { setError(res.error); return }   // keep the typed text
          setName(res.data.name)
          changed = true
        }
        if ((rel || null) !== reliever) {
          const res = await setStoreGroupReliever({ anchorId: group.anchorId, seenMembers: group.memberIds, detachmentId: rel || null })
          if ('error' in res) { setError(res.error); return }
          setReliever(rel || null)
          changed = true
        }
        setEditing(false)
      } catch (e) {
        // Controller ruling: a rejected action (role refusal throws) is a failure, not a hang.
        rethrowIfRedirect(e)
        setError(ACTION_FAILED_MESSAGE)
      } finally {
        inFlight.current = false
        setPending(false)
        // After the write is released, so the refresh can never hold the editor disabled. A partial
        // save (name stored, reliever refused) still refreshes so the page matches the server.
        if (changed) refresh()
      }
    })
  }

  const relieverSelect = (cls: string) => (
    <select
      aria-label={`Reliever branch for ${label}`}
      value={relDraft}
      disabled={pending}
      onChange={(e) => setRelDraft(e.target.value)}
      className={cls}
    >
      <option value="">Reliever: first branch (default)</option>
      {group.members.map((m) => <option key={m.id} value={m.id}>Reliever: {m.name}</option>)}
    </select>
  )

  const labelEl = (
    <span className={`text-xs font-bold${caps} ${text}`}>
      {label}
      {name ? <span className="normal-case tracking-normal font-semibold"> · {name}</span> : null}
    </span>
  )
  if (!canEdit) return labelEl

  const pencil = (
    <button
      ref={pencilRef}
      type="button"
      onClick={begin}
      aria-label={`Rename ${label}`}
      title={`Rename ${label}`}
      className={`${TAP_MD} inline-flex items-center justify-center rounded p-1 ${light ? 'text-muted-foreground hover:text-foreground hover:bg-card' : 'text-white/80 hover:text-white hover:bg-white/10'}`}
    >
      <Pencil className="h-3.5 w-3.5" aria-hidden />
    </button>
  )

  if (variant === 'desktop') {
    if (!editing) return <span className="inline-flex items-center gap-1">{labelEl}{pencil}</span>
    return (
      <form
        className="inline-flex flex-wrap items-center gap-2"
        onSubmit={(e) => { e.preventDefault(); save(draft) }}
        onKeyDown={(e) => { if (e.key === 'Escape' && !pending) { e.preventDefault(); cancel() } }}
      >
        <span className={`text-xs font-bold${caps} ${text}`}>{label}</span>
        <input
          aria-label={`Name for ${label}`}
          value={draft}
          maxLength={GROUP_NAME_MAX}
          autoFocus
          disabled={pending}
          onChange={(e) => setDraft(e.target.value)}
          className={`h-7 w-48 rounded border px-2 text-xs ${field}`}
          placeholder="e.g. Iloilo"
        />
        {relieverSelect(`h-7 max-w-[14rem] rounded border px-1 text-xs ${field}`)}
        <button type="submit" disabled={pending} className={`${TAP_MD} rounded px-2 text-xs font-semibold disabled:opacity-50 ${light ? 'bg-primary text-primary-foreground' : 'bg-white text-blue-700'}`}>Save</button>
        <button type="button" disabled={pending} onClick={cancel} className={`${TAP_MD} rounded px-2 text-xs ${light ? 'text-foreground' : 'text-white/90'}`}>Cancel</button>
        {error ? <span role="alert" className={`text-xs ${light ? 'text-danger-fg' : 'text-red-100'}`}>{error}</span> : null}
      </form>
    )
  }

  return (
    <span className="inline-flex items-center gap-1">
      {labelEl}
      {pencil}
      {/* Dismissal is ignored while a write is in flight, so a late error lands on an open editor with the text intact. */}
      <Sheet open={editing} onOpenChange={(o) => { if (!o && !pending) cancel() }}>
        <SheetContent side="bottom" className="space-y-3 p-4">
          <SheetHeader>
            <SheetTitle>Rename {label}</SheetTitle>
            <SheetDescription>The name stays with this group when its number changes.</SheetDescription>
          </SheetHeader>
          <form onSubmit={(e) => { e.preventDefault(); save(draft) }} className="space-y-3">
            <input
              aria-label={`Name for ${label}`}
              value={draft}
              maxLength={GROUP_NAME_MAX}
              disabled={pending}
              onChange={(e) => setDraft(e.target.value)}
              className={`h-11 w-full rounded border px-3 text-base ${field}`}
              placeholder="e.g. Iloilo"
            />
            {relieverSelect(`h-11 w-full rounded border px-2 text-base ${field}`)}
            {error ? <p role="alert" className={`text-sm ${light ? 'text-danger-fg' : 'text-red-600'}`}>{error}</p> : null}
            <div className="flex gap-2">
              <button type="submit" disabled={pending} className={`${TAP_MD} flex-1 rounded px-3 text-sm font-semibold disabled:opacity-50 ${light ? 'bg-primary text-primary-foreground' : 'bg-blue-700 text-white'}`}>Save</button>
              <button type="button" disabled={pending} onClick={() => { setDraft(''); save('', relDraft) }} className={`${TAP_MD} rounded border px-3 text-sm`}>Clear</button>
              <button type="button" disabled={pending} onClick={cancel} className={`${TAP_MD} rounded px-3 text-sm`}>Cancel</button>
            </div>
          </form>
        </SheetContent>
      </Sheet>
    </span>
  )
}
