'use client'
import ConnectionErrorCard from '@/components/errors/ConnectionErrorCard'
import SignedOutCard from '@/components/errors/SignedOutCard'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useChunkRecovery } from '@/lib/use-chunk-recovery'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function DailyTimeRecordError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const mode = useChunkRecovery(error, '[DailyTimeRecordError]')

  if (isSignedOutRejection(error)) return <SignedOutCard reset={reset} />
  if (mode !== 'surface') return <ConnectionErrorCard mode={mode} />

  return (
    <div className="p-4 md:p-6">
      <Panel title="This page couldn't load">
        <p className="text-sm">Something went wrong opening the DTR page. Try again; if it keeps happening, tell the office.</p>
        <Button type="button" variant="outline" className={`mt-4 ${TAP_MD}`} onClick={reset}>Try again</Button>
      </Panel>
    </div>
  )
}
