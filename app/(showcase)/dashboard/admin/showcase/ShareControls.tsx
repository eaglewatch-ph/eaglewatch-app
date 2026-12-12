// app/(showcase)/dashboard/admin/showcase/ShareControls.tsx
'use client'

// Shareable demo links + QR handoff + named presets (spec §7 D2 folds #1+#4).
// The popover offers: Copy link (writes the hash into the address bar so the
// visible URL matches), a QR of the same URL ("open this view on a phone"),
// and named preset views ("demo scripts") persisted in localStorage.

import * as React from 'react'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'

type Preset = { name: string; hash: string }

const PRESETS_KEY = 'showcase-presets-v1'

function loadPresets(): Preset[] {
  try {
    const raw = window.localStorage.getItem(PRESETS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr)
      ? arr.filter((p): p is Preset => typeof p?.name === 'string' && typeof p?.hash === 'string')
      : []
  } catch {
    return []
  }
}

function savePresets(list: Preset[]) {
  try { window.localStorage.setItem(PRESETS_KEY, JSON.stringify(list)) } catch { /* private mode */ }
}

type Props = {
  /** Builds the current view's hash (no leading '#'). */
  buildHash: () => string
  /** Apply a stored hash to the live view. */
  onApplyHash: (hash: string) => void
  theme: ShowcaseTheme
}

export default function ShareControls({ buildHash, onApplyHash, theme }: Props) {
  const [open, setOpen] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  const flashTimer = useResetTimer()
  const [qr, setQr] = React.useState<string | null>(null)
  const [presets, setPresets] = React.useState<Preset[]>([])
  const [presetName, setPresetName] = React.useState('')
  const rootRef = React.useRef<HTMLDivElement>(null)

  const currentUrl = React.useCallback(() => {
    const hash = buildHash()
    return `${window.location.origin}${window.location.pathname}${hash ? '#' + hash : ''}`
  }, [buildHash])

  // (Re)generate the QR each time the popover opens — it encodes the view at
  // open time. qrcode is dynamically imported so it never costs the base route.
  const openPopover = React.useCallback(() => {
    setOpen(true)
    setPresets(loadPresets())
    setQr(null)
    const url = currentUrl()
    import('qrcode')
      // 300px source for a 150px CSS render — stays crisp on 2x displays.
      .then((QRCode) => QRCode.toDataURL(url, { width: 300, margin: 1 }))
      .then(setQr)
      .catch(() => setQr(null))
  }, [currentUrl])

  // Light dismiss: click outside or Escape.
  React.useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    // stopImmediatePropagation: one Esc closes ONLY the popover — without it
    // the app's global handler would also exit a running tour/lapse.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setOpen(false); e.stopImmediatePropagation() }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const copyLink = React.useCallback(() => {
    const url = currentUrl()
    // Reflect the link in the address bar so what you see is what you copied.
    window.history.replaceState(null, '', url)
    void navigator.clipboard?.writeText(url).then(() => {
      setCopied(true)
      flashTimer.after(() => setCopied(false), 1_800)
    })
  }, [currentUrl, flashTimer])

  const savePreset = React.useCallback(() => {
    const name = presetName.trim()
    if (!name) return
    const next = [...presets.filter((p) => p.name !== name), { name, hash: buildHash() }]
    setPresets(next)
    savePresets(next)
    setPresetName('')
  }, [presetName, presets, buildHash])

  const deletePreset = React.useCallback((name: string) => {
    const next = presets.filter((p) => p.name !== name)
    setPresets(next)
    savePresets(next)
  }, [presets])

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => (open ? setOpen(false) : openPopover())}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(TAP_ALWAYS, 'rounded-xl border px-3 py-2 text-xs font-medium backdrop-blur-md transition-opacity hover:opacity-80')}
        style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder, color: theme.chrome.text }}
      >
        Share
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Share this view"
          className="absolute right-0 top-full z-20 mt-2 w-[280px] rounded-2xl border p-4 backdrop-blur-md"
          style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder, color: theme.chrome.text }}
        >
          <button
            type="button"
            onClick={copyLink}
            className={cn(TAP_ALWAYS, 'w-full rounded-xl border px-3 py-2 text-xs font-semibold transition-opacity hover:opacity-80')}
            style={{ borderColor: theme.chrome.panelBorder, color: theme.chrome.accent }}
          >
            {copied ? 'Copied ✓' : 'Copy link to this view'}
          </button>

          <div className="mt-3 flex flex-col items-center gap-1.5">
            {qr ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={qr} alt="QR code for this view" width={150} height={150} className="rounded-lg" />
            ) : (
              <div className="flex h-[150px] w-[150px] items-center justify-center text-[10px]" style={{ color: theme.chrome.textMuted }}>
                Generating QR…
              </div>
            )}
            <div className="text-[10px] uppercase tracking-[0.15em]" style={{ color: theme.chrome.textMuted }}>
              Scan to open on a phone
            </div>
          </div>

          <div className="mt-3 border-t pt-3" style={{ borderColor: theme.chrome.panelBorder }}>
            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.15em]" style={{ color: theme.chrome.textMuted }}>
              Preset views
            </div>
            <div className="flex gap-1.5">
              <input
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') savePreset() }}
                placeholder="Name this view…"
                aria-label="Preset name"
                className={cn(TAP_ALWAYS, 'min-w-0 flex-1 rounded-lg border bg-transparent px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400')}
                style={{ borderColor: theme.chrome.panelBorder, color: theme.chrome.text }}
              />
              <button
                type="button"
                onClick={savePreset}
                disabled={!presetName.trim()}
                className={cn(TAP_ALWAYS, 'rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-opacity hover:opacity-80 disabled:opacity-40')}
                style={{ borderColor: theme.chrome.panelBorder, color: theme.chrome.accent }}
              >
                Save
              </button>
            </div>
            {presets.length > 0 && (
              <ul className="mt-2 flex max-h-40 flex-col gap-1 overflow-y-auto">
                {presets.map((p) => (
                  <li key={p.name} className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => { onApplyHash(p.hash); setOpen(false) }}
                      className={cn(TAP_ALWAYS, 'min-w-0 flex-1 truncate rounded-lg px-2 py-1.5 text-left text-xs transition-opacity hover:opacity-80')}
                      style={{ color: theme.chrome.text }}
                      title={`Apply "${p.name}"`}
                    >
                      {p.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => deletePreset(p.name)}
                      aria-label={`Delete preset ${p.name}`}
                      className={cn(TAP_ICON_ALWAYS, 'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-sm transition-opacity hover:opacity-70')}
                      style={{ color: theme.chrome.textMuted }}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
