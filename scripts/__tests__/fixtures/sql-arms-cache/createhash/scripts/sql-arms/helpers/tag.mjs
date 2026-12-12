import { createHash } from 'node:crypto'

export const tag = () => `-- ${createHash('sha256').update('fixed').digest('hex')}`
