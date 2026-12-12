// lib/awol/confirm-notify-content.ts  (#8 supervisor notice on confirm)
export const AWOL_CONFIRMED_TITLE = 'A guard at your detachment was confirmed AWOL'

export function buildAwolConfirmedBody(input: {
  name: string; code: string; detachment: string | null
}): string {
  const at = input.detachment ? ` at ${input.detachment}` : ''
  return `${input.name} (${input.code})${at} was confirmed AWOL by Deployment. ` +
    `The post is effectively vacated — please arrange a reliever or augmentation and update the roster.`
}
