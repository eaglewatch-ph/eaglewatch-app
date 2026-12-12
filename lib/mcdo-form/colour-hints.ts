// One-line colour guidance (spec D6): follow McDo's own lists. Nothing is recoloured; this is a hint on the guard form's
// colour picker and on the SA approve step. Plain constants: safe to import from client components.
import type { McdoColour } from './types'

export const COLOUR_HINTS: Record<McdoColour, string> = {
  blue: '',
  red: 'Code Red: broken CCTV, alarm, fake-bill detector or other major equipment.',
  orange: 'Code Orange: broken minor equipment or lighting.',
  green: '',
}
