'use client'

// "Print draft DMC" in a site's header row (supervisors portal). The draft is opened in a new tab, and an "Open PDF" link
// stays for a phone that blocks the pop-up. Key it by site and period, so another period never keeps this one's link.
import { useEffect, useRef, useState } from 'react'
import { previewSupervisorDmc } from '@/app/dashboard/supervisors-portal/dmc/actions'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

export default function DraftDmcButton({ detachmentId, periodStart, periodEnd }: { detachmentId: string; periodStart: string; periodEnd: string }) {
  const [state, setState] = useState<{ busy: boolean; error?: string; link?: string }>({ busy: false })
  const urlRef = useRef<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    }
  }, [])

  async function print() {
    setState({ busy: true })
    try {
      const r = await previewSupervisorDmc({ detachmentId, periodStart, periodEnd })
      if (!mounted.current) return
      if (!r.ok) return setState({ busy: false, error: r.error })
      const bytes = Uint8Array.from(atob(r.data.base64), (c) => c.charCodeAt(0))
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
      urlRef.current = url
      // `noopener` makes window.open return null even when the tab opened, so a blocked pop-up can't be told apart: always leave the link.
      window.open(url, '_blank', 'noopener')
      setState({ busy: false, link: url })
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'dmc:draft-print')
      setState({ busy: false, error: actionFailureText(e, failedText('Draft DMC')) })
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="xs" className={TAP_MD} disabled={state.busy} onClick={print}>
        {state.busy ? 'Preparing…' : 'Print draft DMC'}
      </Button>
      {state.link && <a className={`${TAP_MD} inline-flex items-center text-xs underline`} href={state.link} target="_blank" rel="noopener">Open PDF</a>}
      {state.error && <span role="alert" className="text-xs text-destructive">{state.error}</span>}
    </>
  )
}
