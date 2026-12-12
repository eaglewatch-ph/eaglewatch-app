import { getRetroGateState } from '@/lib/training/gate-server'

export async function RetroLockedNotice() {
  const retro = await getRetroGateState()
  if (!retro?.locked) return null
  return (
    <div role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
      <p className="font-medium">Your access is currently restricted because {retro.curriculumName || 'an enforced curriculum'} needs re-certification.</p>
      <p className="mt-1 text-red-700">Complete the {retro.reason === 'overdue' ? 'overdue refresher' : 'remaining training'} below to restore full access. Sound-off, DTR, settings, and notifications remain available.</p>
    </div>
  )
}
