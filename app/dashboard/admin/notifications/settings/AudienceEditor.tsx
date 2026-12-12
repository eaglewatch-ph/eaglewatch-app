// app/dashboard/admin/notifications/settings/AudienceEditor.tsx
'use client'
import { useEffect, useRef, useState, useTransition } from 'react'
import { audienceLabel, paletteForSource, targetId } from '@/lib/notifications/audience-labels'
import type { AudienceTarget, NotificationSource } from '@/lib/notifications/registry-types'
import { updateNotificationRegistry } from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export function AudienceEditor(props: {
  source: NotificationSource; notifKey: string; value: AudienceTarget[]
}) {
  const [open, setOpen] = useState(false)
  const [sel, setSel] = useState<AudienceTarget[]>(props.value)
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const extInSel = sel.find((x): x is Extract<AudienceTarget, { t: 'external_emails' }> => x.t === 'external_emails')
  const [extText, setExtText] = useState(extInSel?.emails.join(', ') ?? '')
  const wrapperRef = useRef<HTMLDivElement>(null)
  const palette = paletteForSource(props.source)
  const selIds = new Set(sel.map(targetId))

  function close() {
    setSel(props.value)
    const ext = props.value.find((x): x is Extract<AudienceTarget, { t: 'external_emails' }> => x.t === 'external_emails')
    setExtText(ext?.emails.join(', ') ?? '')
    setErr(null); setOpen(false)
  }

  function toggle(t: AudienceTarget) {
    setSel(prev => selIds.has(targetId(t))
      ? prev.filter(x => targetId(x) !== targetId(t))
      : [...prev.filter(x => x.t !== 'retain'), t])  // adding a real target clears "retain"
  }
  function save() {
    setErr(null)
    const emails = extText.split(',').map(s => s.trim()).filter(Boolean)
    const base = sel.filter(x => x.t !== 'external_emails' && (emails.length === 0 || x.t !== 'retain'))
    const next: AudienceTarget[] = emails.length > 0 ? [...base, { t: 'external_emails', emails }] : base
    start(async () => {
      const r = await updateNotificationRegistry(props.source, props.notifKey, { audience: next })
      if (r.error) setErr(r.error); else { setSel(next); setOpen(false) }
    })
  }

  useEffect(() => {
    if (!open) return
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') close()
    }
    function onMouseDown(e: MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) close()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onMouseDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onMouseDown)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  return (
    <div className="relative" ref={wrapperRef}>
      <button onClick={() => setOpen(o => !o)}
        className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-border bg-muted px-3 text-xs font-medium text-foreground hover:border-muted-foreground')}>
        Edit audience
      </button>
      {open && (
        <div className="absolute left-0 z-50 mt-1 w-80 max-w-[calc(100vw-4rem)] rounded-lg border bg-card p-3 shadow-lg">
          <div className="text-xs font-semibold mb-2">Who receives this?</div>
          <div className="max-h-64 overflow-y-auto space-y-1">
            {palette.map(t => (
              <label key={targetId(t)} className={cn(TAP_MD, 'flex items-center gap-2 text-sm py-0.5 cursor-pointer')}>
                {/* tap-ok: wrapping <label> above carries TAP_MD — a native checkbox is a replaced element and generates no ::before for a slop */}
                <input type="checkbox" checked={selIds.has(targetId(t))} onChange={() => toggle(t)} />
                {audienceLabel(t)}
              </label>
            ))}
            {props.source === 'admin' && (
              <div className="border-t pt-2 mt-1">
                <div className="text-xs font-medium mb-1">Also email (no account needed)</div>
                <input
                  type="text"
                  value={extText}
                  onChange={e => setExtText(e.target.value)}
                  placeholder="ops@eaglewatch.ph, hr@…"
                  className={cn(TAP_MD, 'w-full rounded border px-2 py-1 text-base md:text-sm bg-background')}
                />
              </div>
            )}
            <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm py-0.5 cursor-pointer border-t pt-1 mt-1')}>
              {/* tap-ok: wrapping <label> above carries TAP_MD — a native checkbox is a replaced element and generates no ::before for a slop */}
              <input type="checkbox" checked={sel.some(x => x.t === 'retain')}
                onChange={() => setSel(sel.some(x => x.t === 'retain') ? [] : [{ t: 'retain' }])} />
              Keep current recipients (don&apos;t override)
            </label>
          </div>
          {err && <div className="text-xs text-destructive mt-2">{err}</div>}
          <div className="flex justify-end gap-2 mt-3">
            <button onClick={close} className={cn(TAP_MD, 'text-xs px-2 py-1 rounded border')}>Cancel</button>
            <button onClick={save} disabled={pending}
              className={cn(TAP_MD, 'text-xs px-2 py-1 rounded bg-primary text-primary-foreground disabled:opacity-50')}>
              {pending ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
