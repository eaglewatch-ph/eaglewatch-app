// The `?nudge=` a new detachment's page is opened with. Once the detachment row exists, createDetachment never returns an
// error (a resubmit would create a second detachment): what did not save is said on the new page instead.
import { EMAIL_COLLISION_WARNING, MISSING_RECIPIENTS_NUDGE } from '@/lib/detachments/remediation'
import { MCDO_STORE_TYPE_NUDGE, MCDO_STORE_TYPE_NUDGE_TEXT } from '@/lib/mcdo-stores/constants'

// "may": a lost reply can leave a write saved, and adding it again blindly would count the guards twice.
export const NOT_SAVED_PREFIX = 'The detachment was created, but not everything may have saved. Check:'

const STEPS = {
  idof_line: { tab: 'manhours', text: 'the authorized manhours line (Authorized Manhours tab; add it if it is missing).' },
  supervisors: { tab: 'supervisors', text: 'the supervisors (Supervisors tab; add them if they are missing).' },
  start_dates: { tab: 'supervisors', text: "the supervisors' Start Dates (Supervisors tab; correct them and save)." },
  screening: { tab: 'requirements', text: 'the screening requirements (Client requirements tab; fill them in and save).' },
} as const

export type CreateStep = keyof typeof STEPS

const isStep = (code: string): code is CreateStep => Object.hasOwn(STEPS, code)

/** The query string after `?created=1` when steps failed: every failed step, and the tab of the first one. */
export function failedStepsQuery(failed: readonly CreateStep[], storeTypeFailed: boolean): string {
  const codes = [...failed, ...(storeTypeFailed ? [MCDO_STORE_TYPE_NUDGE] : [])]
  if (codes.length === 0) return ''
  return `&nudge=${codes.join(',')}${failed.length > 0 ? `&tab=${STEPS[failed[0]].tab}` : ''}`
}

export function createNudgeText(nudge: string | string[] | undefined): string | undefined {
  // A repeated ?nudge= arrives as an array.
  if (!nudge || typeof nudge !== 'string') return undefined
  if (nudge === 'no_recipients') return MISSING_RECIPIENTS_NUDGE
  if (nudge === 'email_collision') return EMAIL_COLLISION_WARNING
  const codes = nudge.split(',')
  const failed = codes.filter(isStep).map((code) => STEPS[code].text)
  const parts = [
    ...(failed.length > 0 ? [`${NOT_SAVED_PREFIX} ${failed.join(' Also ')}`] : []),
    ...(codes.includes(MCDO_STORE_TYPE_NUDGE) ? [MCDO_STORE_TYPE_NUDGE_TEXT] : []),
  ]
  return parts.length > 0 ? parts.join(' ') : undefined
}
