// @ts-nocheck — fixture: an explicit .ts import specifier is what Node 24 type stripping accepts, tsc here does not.
import { y } from '../../../lib/not-covered/y.ts'
export const h: number = y
